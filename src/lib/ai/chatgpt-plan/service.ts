import { prisma } from "@/lib/prisma";
import { lookupCapabilities, type ModelCapabilities } from "@/lib/ai/catalog";
import { availableEfforts, resolveEffort } from "@/lib/ai/effort";
import {
  CHATGPT_PLAN_KIND,
  PENDING_TTL_MS,
  REDIRECT_URI,
  REQUIRED_PLAN_SCOPE,
  USAGE_URL,
  resolvePlanEndpoints,
  sameOrigin,
  type PlanEndpoints,
} from "./config";
import { LoginError, PlanError, planErrorFromApi } from "./errors";
import {
  buildAuthorizeUrl,
  createPkce,
  fetchDiscovery,
  parseCallbackUrl,
  randomState,
  safeOAuthErrorCode,
} from "./oauth";
import crypto from "node:crypto";
import {
  consumePendingSignIn,
  disconnectPlanConnection,
  ensurePlanAccessToken,
  expirePlanAccessToken,
  exchangeAndSaveSignIn,
  ensurePlanConnectionRow,
  getPlanProviderForUser,
  readPendingAuthorizeContext,
  setScheduledUseAllowed,
  startPendingSignIn,
} from "./store";
import { buildPlanConnectionDTO, type PlanConnectionDTO } from "./status";

export interface PlanModelInfo {
  slug: string;
  displayName: string;
  contextWindow: number | null;
  reasoningEfforts: string[];
}

export function assertPlanApiUrl(
  endpoints: PlanEndpoints,
  rawUrl: string,
  leaf: string
): URL {
  const url = new URL(rawUrl);
  if (!sameOrigin(url.toString(), endpoints.apiBase)) {
    throw new PlanError("unsupported", {
      message: "Refusing to send ChatGPT plan credentials to an unexpected host.",
    });
  }
  const base = new URL(endpoints.apiBase);
  const basePath = base.pathname.replace(/\/+$/, "");
  if (url.pathname !== `${basePath}/${leaf}`) {
    throw new PlanError("unsupported");
  }
  return url;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePlanModelsBody(body: unknown): PlanModelInfo[] {
  if (!isRecord(body) || !Array.isArray(body.models)) {
    throw new PlanError("temporary");
  }
  const models: PlanModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of body.models) {
    if (!isRecord(raw) || raw.visibility !== "list") continue;
    const slug = typeof raw.slug === "string" ? raw.slug.trim() : "";
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const displayName =
      typeof raw.display_name === "string" && raw.display_name.trim()
        ? raw.display_name.trim()
        : slug;
    const contextWindow =
      typeof raw.context_window === "number" &&
      Number.isFinite(raw.context_window) &&
      raw.context_window > 0
        ? Math.floor(raw.context_window)
        : null;
    const reasoningEfforts: string[] = [];
    if (Array.isArray(raw.supported_reasoning_levels)) {
      for (const level of raw.supported_reasoning_levels) {
        const effort =
          isRecord(level) && typeof level.effort === "string"
            ? level.effort.trim().toLowerCase()
            : null;
        if (effort && !reasoningEfforts.includes(effort)) {
          reasoningEfforts.push(effort);
        }
      }
    }
    models.push({ slug, displayName, contextWindow, reasoningEfforts });
  }
  return models;
}


export async function assertPlanConnectionUsable(
  userId: string,
  providerId: string
): Promise<void> {
  const userCount = await prisma.user.count();
  if (userCount !== 1) throw new PlanError("multiple_users");
  const provider = await getPlanProviderForUser(userId, providerId);
  const conn = provider?.planConnection;
  if (
    !conn ||
    conn.status !== "connected" ||
    !conn.accessToken ||
    !conn.refreshToken ||
    !conn.clientId
  ) {
    throw new PlanError("reauthorization_required");
  }
}

export async function getPlanAccessToken(
  userId: string,
  providerId: string
): Promise<string> {
  return ensurePlanAccessToken({ userId, providerId });
}

export async function listPlanModels(
  userId: string,
  providerId: string
): Promise<PlanModelInfo[]> {
  const provider = await getPlanProviderForUser(userId, providerId);
  if (!provider) throw new Error("Provider not found");
  const userCount = await prisma.user.count();
  if (userCount !== 1) throw new PlanError("multiple_users");
  const token = await ensurePlanAccessToken({ userId, providerId });
  const endpoints = resolvePlanEndpoints();
  const url = assertPlanApiUrl(endpoints, `${endpoints.apiBase}/models`, "models");
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new PlanError("temporary");
  }
  const text = await response.text();
  let body: unknown = null;
  if (text.trim()) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  if (!response.ok) {
    if (response.status === 401) {
      await expirePlanAccessToken(providerId, token).catch(() => {});
    }
    throw planErrorFromApi(response.status, body);
  }
  return parsePlanModelsBody(body);
}

export interface DerivedPlanModelCapabilities {
  contextLength: number | null;
  maxOutput: number | null;
  reasoningStyle: ModelCapabilities["reasoningStyle"];
  effortValues: string[];
  supportsTools: boolean;
  defaultEffort: string;
}

const UNIFIED_EFFORTS = ["none", "low", "medium", "high"] as const;

function catalogEffortValues(caps: ModelCapabilities | null): string[] {
  if (!caps) return [...UNIFIED_EFFORTS];
  if (caps.reasoningStyle === "effort") return caps.effortValues;
  if (caps.reasoningStyle === "toggle") return ["none", "high"];
  if (caps.reasoningStyle === "budget") {
    return ["none", "low", "medium", "high"];
  }
  return [];
}

export function derivePlanModelCapabilities(
  caps: ModelCapabilities | null,
  planModel: PlanModelInfo
): DerivedPlanModelCapabilities {
  const planEfforts = new Set(
    planModel.reasoningEfforts.map((effort) => effort.toLowerCase())
  );
  const catalogEfforts = new Set(catalogEffortValues(caps));
  const effortValues = UNIFIED_EFFORTS.filter(
    (effort) => planEfforts.has(effort) && catalogEfforts.has(effort)
  );
  const reasoningStyle = effortValues.length > 0 ? "effort" : null;
  const efforts = availableEfforts({
    reasoningStyle,
    effortValues,
    maxOutput: caps?.maxOutput ?? null,
  });
  let defaultEffort = "medium";
  if (efforts.length > 0) {
    if (efforts.includes("medium")) defaultEffort = "medium";
    else if (efforts.includes("low")) defaultEffort = "low";
    else defaultEffort = efforts[0];
  }
  return {
    contextLength: planModel.contextWindow ?? caps?.contextLength ?? null,
    maxOutput: caps?.maxOutput ?? null,
    reasoningStyle,
    effortValues,
    supportsTools: caps?.supportsTools ?? true,
    defaultEffort,
  };
}

export async function getPlanModelForUser(
  userId: string,
  providerId: string,
  modelId: string
): Promise<{
  planModel: PlanModelInfo;
  capabilities: DerivedPlanModelCapabilities;
}> {
  const models = await listPlanModels(userId, providerId);
  const planModel = models.find((m) => m.slug === modelId);
  if (!planModel) {
    throw new PlanError("model_unavailable");
  }
  const caps = await lookupCapabilities(CHATGPT_PLAN_KIND, null, modelId);
  return {
    planModel,
    capabilities: derivePlanModelCapabilities(caps, planModel),
  };
}

export async function syncPlanModels(
  providerId: string,
  models: PlanModelInfo[]
): Promise<void> {
  const bySlug = new Map(models.map((m) => [m.slug, m]));
  const existing = await prisma.aIModel.findMany({
    where: { providerId },
  });
  for (const model of existing) {
    const planModel = bySlug.get(model.modelId);
    if (!planModel) {
      if (model.available) {
        await prisma.aIModel.update({
          where: { id: model.id },
          data: { available: false },
        });
      }
      continue;
    }
    const caps = await lookupCapabilities(CHATGPT_PLAN_KIND, null, model.modelId);
    const derived = derivePlanModelCapabilities(caps, planModel);
    const allowedEfforts = availableEfforts({
      reasoningStyle: derived.reasoningStyle,
      effortValues: derived.effortValues,
      maxOutput: derived.maxOutput,
    });
    const defaultEffort = resolveEffort(
      {
        reasoningStyle: derived.reasoningStyle,
        effortValues: derived.effortValues,
        maxOutput: derived.maxOutput,
        defaultEffort: model.defaultEffort,
      },
      model.defaultEffort
    );
    await prisma.aIModel.update({
      where: { id: model.id },
      data: {
        available: true,
        displayName:
          model.displayName && model.displayName !== model.modelId
            ? model.displayName
            : planModel.displayName,
        contextLength: derived.contextLength,
        maxOutput: derived.maxOutput,
        reasoningStyle: derived.reasoningStyle,
        effortValues: derived.effortValues,
        supportsTools: derived.supportsTools,
        capabilitySource: "plan",
        defaultEffort:
          defaultEffort && allowedEfforts.includes(defaultEffort)
            ? defaultEffort
            : derived.defaultEffort,
      },
    });
  }
}

export async function startPlanSignIn(
  userId: string,
  providerId: string
): Promise<{ url: string; expiresAt: number }> {
  const userCount = await prisma.user.count();
  if (userCount !== 1) throw new PlanError("multiple_users");
  const provider = await getPlanProviderForUser(userId, providerId);
  if (!provider) throw new Error("Provider not found");
  const endpoints = resolvePlanEndpoints();
  try {
    await fetchDiscovery(endpoints);
  } catch (err) {
    if (err instanceof LoginError) {
      throw new PlanError("temporary");
    }
    throw err;
  }
  await ensurePlanConnectionRow(providerId);
  const pkce = createPkce();
  const state = randomState();
  const nonce = randomState();
  const expiresAt = Date.now() + PENDING_TTL_MS;
  const pending = await startPendingSignIn({
    userId,
    providerId,
    state,
    nonce,
    verifier: pkce.verifier,
    redirectUri: REDIRECT_URI,
    expiresAt,
  });
  const url = buildAuthorizeUrl({
    endpoints,
    clientId: pending.clientId,
    idToken: pending.idToken,
    hostId: pending.hostId,
    state,
    nonce,
    challenge: pkce.challenge,
    reauth: pending.reauth,
  });
  return { url, expiresAt };
}


export async function buildPendingAuthorizeUrl(
  userId: string,
  providerId: string
): Promise<string | null> {
  const userCount = await prisma.user.count();
  if (userCount !== 1) throw new PlanError("multiple_users");
  const context = await readPendingAuthorizeContext(userId, providerId);
  if (!context) return null;
  const endpoints = resolvePlanEndpoints();
  const challenge = crypto
    .createHash("sha256")
    .update(context.pending.verifier, "ascii")
    .digest("base64url");
  return buildAuthorizeUrl({
    endpoints,
    clientId: context.clientId,
    idToken: context.idToken,
    hostId: context.hostId,
    state: context.pending.state,
    nonce: context.pending.nonce,
    challenge,
    reauth: context.pending.reauth,
  });
}

export async function completePlanSignIn(
  userId: string,
  providerId: string,
  rawCallbackUrl: string
): Promise<{ accountChanged: boolean }> {
  const provider = await getPlanProviderForUser(userId, providerId);
  if (!provider) throw new Error("Provider not found");
  const callback = parseCallbackUrl(rawCallbackUrl);
  const consumed = await consumePendingSignIn({
    userId,
    providerId,
    callback,
  });
  switch (consumed.kind) {
    case "no_pending":
      throw new LoginError(
        "no_pending",
        "No sign-in is in progress, or this link was already used. Start again."
      );
    case "state_mismatch":
      throw new LoginError(
        "state_mismatch",
        "The pasted URL does not match this sign-in attempt. Paste the full URL from the latest attempt or start again."
      );
    case "expired":
      throw new LoginError(
        "expired",
        "This sign-in attempt expired. Start again."
      );
    case "oauth_error": {
      if (consumed.code === "access_denied") {
        throw new LoginError("denied", "Sign-in was cancelled (access denied).");
      }
      throw new LoginError(
        "token_exchange",
        `Sign-in failed (${safeOAuthErrorCode(consumed.code)}). Start again.`
      );
    }
    case "missing_client_id":
      throw new LoginError(
        "missing_client_id",
        "Sign-in did not complete registration. Start again."
      );
    case "client_id_mismatch":
      throw new LoginError(
        "client_id_mismatch",
        "The pasted URL belongs to a different sign-in registration. Start again."
      );
    case "missing_code":
      throw new LoginError(
        "token_exchange",
        "The pasted URL is missing its authorization code. Start again."
      );
    case "ok":
      break;
  }

  const saved = await exchangeAndSaveSignIn({
    userId,
    providerId,
    callback,
    pending: consumed.pending,
    issuedClientId: consumed.issuedClientId,
  });

  try {
    const models = await listPlanModels(userId, providerId);
    await syncPlanModels(providerId, models);
  } catch (err) {
    const planErr = err instanceof PlanError ? err : null;
    console.warn(
      "[ChatGPTPlan] Connected, but could not refresh the model list:",
      planErr ? planErr.reason : "unexpected error"
    );
  }

  return { accountChanged: saved.accountChanged };
}

export async function disconnectPlan(
  userId: string,
  providerId: string
): Promise<{ confirmed: boolean; message: string }> {
  const provider = await getPlanProviderForUser(userId, providerId);
  if (!provider) throw new Error("Provider not found");
  return disconnectPlanConnection({ userId, providerId });
}

export async function setPlanScheduledUse(
  userId: string,
  providerId: string,
  allowed: boolean
): Promise<boolean> {
  return setScheduledUseAllowed({ userId, providerId, allowed });
}

export async function getPlanConnectionStatus(
  userId: string,
  providerId: string
): Promise<PlanConnectionDTO> {
  const provider = await getPlanProviderForUser(userId, providerId);
  if (!provider) throw new Error("Provider not found");
  const userCount = await prisma.user.count();
  return buildPlanConnectionDTO(provider.planConnection, userCount);
}

export async function planProviderStatusForUser(
  userId: string
): Promise<PlanConnectionDTO | null> {
  const provider = await prisma.aIProvider.findFirst({
    where: { userId, kind: CHATGPT_PLAN_KIND },
    select: {
      planConnection: {
        select: {
          status: true,
          clientId: true,
          accessToken: true,
          refreshToken: true,
          pendingSignIn: true,
          pendingExpiresAt: true,
          scheduledUseAllowedAt: true,
        },
      },
    },
  });
  if (!provider) return null;
  const userCount = await prisma.user.count();
  return buildPlanConnectionDTO(provider.planConnection, userCount);
}

export {
  CHATGPT_PLAN_KIND,
  REQUIRED_PLAN_SCOPE,
  USAGE_URL,
  ensurePlanConnectionRow,
};
