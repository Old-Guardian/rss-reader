import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decryptSecret, encryptSecret } from "@/lib/settings";
import {
  CHATGPT_PLAN_KIND,
  resolvePlanEndpoints,
  type PlanEndpoints,
} from "./config";
import { LoginError, PlanError } from "./errors";
import {
  exchangeAuthorizationCode,
  refreshTokens,
  revokeRefreshToken,
  statesMatch,
  validateIdToken,
  fetchDiscovery,
  type ParsedCallback,
} from "./oauth";

const TX_OPTIONS = {
  maxWait: 5000,
  timeout: 20_000,
  isolationLevel: "ReadCommitted" as const,
};

export interface PendingSignInData {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  reauth: boolean;
  savedClientId: string | null;
  revision: number;
  expiresAt: number;
}

function decryptOptional(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return decryptSecret(value);
  } catch {
    return null;
  }
}

function parsePending(ciphertext: string | null): PendingSignInData | null {
  if (!ciphertext) return null;
  try {
    const json = decryptSecret(ciphertext);
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const p = parsed as Record<string, unknown>;
    if (
      typeof p.state !== "string" ||
      typeof p.nonce !== "string" ||
      typeof p.verifier !== "string" ||
      typeof p.redirectUri !== "string" ||
      typeof p.reauth !== "boolean" ||
      typeof p.expiresAt !== "number" ||
      typeof p.revision !== "number"
    ) {
      return null;
    }
    return {
      state: p.state,
      nonce: p.nonce,
      verifier: p.verifier,
      redirectUri: p.redirectUri,
      reauth: p.reauth,
      savedClientId: typeof p.savedClientId === "string" ? p.savedClientId : null,
      revision: p.revision,
      expiresAt: p.expiresAt,
    };
  } catch {
    return null;
  }
}

export async function ensurePlanConnectionRow(providerId: string): Promise<void> {
  await prisma.chatGPTPlanConnection.upsert({
    where: { providerId },
    create: {
      providerId,
      hostId: `urn:uuid:${crypto.randomUUID()}`,
    },
    update: {},
  });
}

export async function getPlanProviderForUser(
  userId: string,
  providerId: string
): Promise<{
  id: string;
  planConnection: {
    status: string;
    clientId: string | null;
    accessToken: string | null;
    refreshToken: string | null;
    pendingSignIn: string | null;
    pendingExpiresAt: Date | null;
    scheduledUseAllowedAt: Date | null;
  } | null;
} | null> {
  return prisma.aIProvider.findFirst({
    where: { id: providerId, userId, kind: CHATGPT_PLAN_KIND },
    select: {
      id: true,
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
}

export async function setScheduledUseAllowed(opts: {
  userId: string;
  providerId: string;
  allowed: boolean;
}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${opts.providerId} FOR UPDATE`;
    const provider = await tx.aIProvider.findFirst({
      where: {
        id: opts.providerId,
        userId: opts.userId,
        kind: CHATGPT_PLAN_KIND,
      },
      select: { id: true },
    });
    if (!provider) throw new Error("Provider not found");
    const conn = await tx.chatGPTPlanConnection.findUnique({
      where: { providerId: opts.providerId },
      select: { status: true, scheduledUseAllowedAt: true },
    });
    if (!opts.allowed) {
      if (conn?.scheduledUseAllowedAt) {
        await tx.chatGPTPlanConnection.update({
          where: { providerId: opts.providerId },
          data: { scheduledUseAllowedAt: null },
        });
      }
      return false;
    }
    if (!conn || conn.status !== "connected") {
      throw new PlanError("reauthorization_required");
    }
    if (!conn.scheduledUseAllowedAt) {
      await tx.chatGPTPlanConnection.update({
        where: { providerId: opts.providerId },
        data: { scheduledUseAllowedAt: new Date() },
      });
    }
    return true;
  }, TX_OPTIONS);
}

export async function startPendingSignIn(opts: {
  userId: string;
  providerId: string;
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  expiresAt: number;
}): Promise<{
  reauth: boolean;
  clientId: string | null;
  idToken: string | null;
  hostId: string;
  expiresAt: number;
}> {
  const provider = await prisma.aIProvider.findFirst({
    where: { id: opts.providerId, userId: opts.userId, kind: CHATGPT_PLAN_KIND },
    select: { id: true },
  });
  if (!provider) throw new Error("Provider not found");

  await ensurePlanConnectionRow(opts.providerId);

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${opts.providerId} FOR UPDATE`;
    const userCount = await tx.user.count();
    if (userCount !== 1) {
      throw new PlanError("multiple_users");
    }
    const conn = await tx.chatGPTPlanConnection.findUnique({
      where: { providerId: opts.providerId },
    });
    if (!conn) throw new Error("Provider not found");

    const clientId = decryptOptional(conn.clientId);
    const idToken = decryptOptional(conn.idToken);
    const hostId = conn.hostId || `urn:uuid:${crypto.randomUUID()}`;
    const revision = conn.revision + 1;
    const pending: PendingSignInData = {
      state: opts.state,
      nonce: opts.nonce,
      verifier: opts.verifier,
      redirectUri: opts.redirectUri,
      reauth: Boolean(clientId),
      savedClientId: clientId,
      revision,
      expiresAt: opts.expiresAt,
    };
    await tx.chatGPTPlanConnection.update({
      where: { providerId: opts.providerId },
      data: {
        hostId,
        revision,
        pendingSignIn: encryptSecret(JSON.stringify(pending)),
        pendingExpiresAt: new Date(opts.expiresAt),
      },
    });
    return {
      reauth: Boolean(clientId),
      clientId,
      idToken,
      hostId,
      expiresAt: opts.expiresAt,
    };
  }, TX_OPTIONS);
}

export type ConsumePendingResult =
  | { kind: "no_pending" }
  | { kind: "state_mismatch" }
  | { kind: "expired" }
  | { kind: "oauth_error"; code: string }
  | { kind: "missing_client_id" }
  | { kind: "client_id_mismatch" }
  | { kind: "missing_code" }
  | {
      kind: "ok";
      pending: PendingSignInData;
      issuedClientId: string;
    };

export async function consumePendingSignIn(opts: {
  userId: string;
  providerId: string;
  callback: ParsedCallback;
  now?: number;
}): Promise<ConsumePendingResult> {
  const now = opts.now ?? Date.now();
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${opts.providerId} FOR UPDATE`;
    const provider = await tx.aIProvider.findFirst({
      where: { id: opts.providerId, userId: opts.userId, kind: CHATGPT_PLAN_KIND },
      select: { id: true },
    });
    if (!provider) return { kind: "no_pending" } as const;
    const conn = await tx.chatGPTPlanConnection.findUnique({
      where: { providerId: opts.providerId },
    });
    if (!conn) return { kind: "no_pending" } as const;
    const pending = parsePending(conn.pendingSignIn);
    if (!pending) return { kind: "no_pending" } as const;

    if (
      pending.expiresAt <= now ||
      (conn.pendingExpiresAt && conn.pendingExpiresAt.getTime() <= now)
    ) {
      await tx.chatGPTPlanConnection.update({
        where: { providerId: opts.providerId },
        data: { pendingSignIn: null, pendingExpiresAt: null },
      });
      return { kind: "expired" } as const;
    }

    if (!statesMatch(pending.state, opts.callback.state)) {
      // A mismatch does not consume the pending attempt so a typo can be fixed.
      return { kind: "state_mismatch" } as const;
    }

    const clearPending = {
      pendingSignIn: null,
      pendingExpiresAt: null,
    } satisfies Prisma.ChatGPTPlanConnectionUpdateInput;

    if (opts.callback.error) {
      await tx.chatGPTPlanConnection.update({
        where: { providerId: opts.providerId },
        data: clearPending,
      });
      return { kind: "oauth_error", code: opts.callback.error } as const;
    }

    let issuedClientId: string;
    let saveClientId = false;
    if (pending.reauth && pending.savedClientId) {
      if (
        opts.callback.clientId &&
        opts.callback.clientId !== pending.savedClientId
      ) {
        await tx.chatGPTPlanConnection.update({
          where: { providerId: opts.providerId },
          data: clearPending,
        });
        return { kind: "client_id_mismatch" } as const;
      }
      issuedClientId = pending.savedClientId;
    } else {
      const cbClient = opts.callback.clientId?.trim() ?? "";
      if (!cbClient || cbClient === "dynamic_agent_client") {
        await tx.chatGPTPlanConnection.update({
          where: { providerId: opts.providerId },
          data: clearPending,
        });
        return { kind: "missing_client_id" } as const;
      }
      issuedClientId = cbClient;
      saveClientId = true;
      // Keep the registration even if the token exchange later fails.
      await tx.chatGPTPlanConnection.update({
        where: { providerId: opts.providerId },
        data: {
          ...clearPending,
          clientId: encryptSecret(issuedClientId),
        },
      });
    }

    if (!opts.callback.code) {
      await tx.chatGPTPlanConnection.update({
        where: { providerId: opts.providerId },
        data: clearPending,
      });
      return { kind: "missing_code" } as const;
    }

    if (!saveClientId) {
      await tx.chatGPTPlanConnection.update({
        where: { providerId: opts.providerId },
        data: clearPending,
      });
    }

    return {
      kind: "ok",
      pending,
      issuedClientId,
    } as const;
  }, TX_OPTIONS);
}

export async function exchangeAndSaveSignIn(opts: {
  userId: string;
  providerId: string;
  callback: ParsedCallback;
  pending: PendingSignInData;
  issuedClientId: string;
}): Promise<{ accountChanged: boolean; connectedAt: Date }> {
  const endpoints = resolvePlanEndpoints();
  const discovery = await fetchDiscovery(endpoints);
  const tokens = await exchangeAuthorizationCode({
    endpoints,
    clientId: opts.issuedClientId,
    code: opts.callback.code!,
    verifier: opts.pending.verifier,
    redirectUri: opts.pending.redirectUri,
    callbackScope: opts.callback.scope ?? undefined,
  });
  try {
    return await saveSignInTokens({ ...opts, endpoints, discovery, tokens });
  } catch (err) {
    // These tokens will never be stored, so do not leave them valid at OpenAI.
    const revocation = await revokeRefreshToken({
      endpoints,
      clientId: opts.issuedClientId,
      refreshToken: tokens.refresh_token,
    });
    if (!revocation.confirmed) {
      console.warn("[ChatGPTPlan] Could not revoke tokens of a failed sign-in");
    }
    throw err;
  }
}

async function saveSignInTokens(opts: {
  userId: string;
  providerId: string;
  pending: PendingSignInData;
  issuedClientId: string;
  endpoints: PlanEndpoints;
  discovery: Awaited<ReturnType<typeof fetchDiscovery>>;
  tokens: Awaited<ReturnType<typeof exchangeAuthorizationCode>>;
}): Promise<{ accountChanged: boolean; connectedAt: Date }> {
  const { endpoints, discovery, tokens } = opts;
  const claims = await validateIdToken({
    idToken: tokens.id_token,
    discovery,
    expectedAudience: opts.issuedClientId,
    expectedNonce: opts.pending.nonce,
  });
  if (!tokens.scopes.includes("chatgpt.tokens.use.direct")) {
    throw new LoginError(
      "scope_missing",
      "Sign-in did not grant permission to use your ChatGPT plan. Start again and allow all requested permissions."
    );
  }

  const connectedAt = new Date();
  const { accountChanged, replaced } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${opts.providerId} FOR UPDATE`;
    const provider = await tx.aIProvider.findFirst({
      where: { id: opts.providerId, userId: opts.userId, kind: CHATGPT_PLAN_KIND },
      select: { id: true },
    });
    if (!provider) {
      throw new LoginError("cancelled", "Sign-in was cancelled. Start again.");
    }
    const userCount = await tx.user.count();
    if (userCount !== 1) {
      throw new PlanError("multiple_users");
    }
    const conn = await tx.chatGPTPlanConnection.findUnique({
      where: { providerId: opts.providerId },
    });
    if (!conn || conn.revision !== opts.pending.revision) {
      throw new LoginError("cancelled", "Sign-in was cancelled. Start again.");
    }
    const previousSubject = decryptOptional(conn.subject);
    const changed = Boolean(previousSubject && previousSubject !== claims.subject);
    const sameAccount = Boolean(
      previousSubject && previousSubject === claims.subject
    );
    const keptNotices = sameAccount
      ? conn.briefingNoticeReasons.filter(
          (r) => r !== "multiple_users" && r !== "reauthorization_required"
        )
      : [];
    await tx.chatGPTPlanConnection.update({
      where: { providerId: opts.providerId },
      data: {
        status: "connected",
        clientId: encryptSecret(opts.issuedClientId),
        subject: encryptSecret(claims.subject),
        accessToken: encryptSecret(tokens.access_token),
        refreshToken: encryptSecret(tokens.refresh_token),
        idToken: encryptSecret(tokens.id_token),
        accessTokenExpiresAt: new Date(Date.now() + tokens.expires_in * 1000),
        scopes: tokens.scopes,
        connectedAt,
        pendingSignIn: null,
        pendingExpiresAt: null,
        ...(sameAccount
          ? { briefingNoticeReasons: keptNotices }
          : { scheduledUseAllowedAt: null, briefingNoticeReasons: [] }),
      },
    });
    const previousRefresh = decryptOptional(conn.refreshToken);
    const previousClientId = decryptOptional(conn.clientId);
    return {
      accountChanged: changed,
      // Only another account's token: revoking the same account's old token
      // could end the grant that was just renewed.
      replaced:
        changed && previousRefresh && previousClientId
          ? { refreshToken: previousRefresh, clientId: previousClientId }
          : null,
    };
  }, TX_OPTIONS);

  if (replaced) {
    const revocation = await revokeRefreshToken({ endpoints, ...replaced });
    if (!revocation.confirmed) {
      console.warn("[ChatGPTPlan] Could not revoke the previous account's tokens");
    }
  }

  return { accountChanged, connectedAt };
}

/**
 * Mark a token the API refused as expired, so the next use refreshes it. If the
 * user revoked access at OpenAI, that refresh moves the connection to
 * "needs_reconnect". Ignored when the stored token has already been replaced.
 */
export async function expirePlanAccessToken(
  providerId: string,
  refusedToken: string
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${providerId} FOR UPDATE`;
    const conn = await tx.chatGPTPlanConnection.findUnique({
      where: { providerId },
      select: { accessToken: true },
    });
    if (decryptOptional(conn?.accessToken) !== refusedToken) return;
    await tx.chatGPTPlanConnection.update({
      where: { providerId },
      data: { accessTokenExpiresAt: new Date(0) },
    });
  }, TX_OPTIONS);
}

export async function ensurePlanAccessToken(opts: {
  userId: string;
  providerId: string;
  minValidMs?: number;
}): Promise<string> {
  const minValidMs = opts.minValidMs ?? 60_000;
  const userCount = await prisma.user.count();
  if (userCount !== 1) throw new PlanError("multiple_users");

  const provider = await prisma.aIProvider.findFirst({
    where: { id: opts.providerId, userId: opts.userId, kind: CHATGPT_PLAN_KIND },
    include: { planConnection: true },
  });
  if (!provider?.planConnection) {
    throw new PlanError("reauthorization_required");
  }
  const conn = provider.planConnection;
  if (
    conn.status !== "connected" ||
    !conn.accessToken ||
    !conn.refreshToken ||
    !conn.clientId
  ) {
    throw new PlanError("reauthorization_required");
  }
  const currentToken = decryptOptional(conn.accessToken);
  if (!currentToken) throw new PlanError("reauthorization_required");
  if (
    conn.accessTokenExpiresAt &&
    conn.accessTokenExpiresAt.getTime() > Date.now() + minValidMs
  ) {
    return currentToken;
  }

  const endpoints = resolvePlanEndpoints();
  let result:
    | { kind: "token"; token: string }
    | { kind: "error"; error: PlanError }
    | { kind: "terminal"; code: string };

  try {
    result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${opts.providerId} FOR UPDATE`;
      const insideCount = await tx.user.count();
      if (insideCount !== 1) {
        return { kind: "error", error: new PlanError("multiple_users") } as const;
      }
      const owned = await tx.aIProvider.findFirst({
        where: {
          id: opts.providerId,
          userId: opts.userId,
          kind: CHATGPT_PLAN_KIND,
        },
        select: { id: true },
      });
      if (!owned) {
        return {
          kind: "error",
          error: new PlanError("reauthorization_required"),
        } as const;
      }
      const fresh = await tx.chatGPTPlanConnection.findUnique({
        where: { providerId: opts.providerId },
      });
      if (!fresh) {
        return {
          kind: "error",
          error: new PlanError("reauthorization_required"),
        } as const;
      }
      if (
        fresh.status !== "connected" ||
        !fresh.refreshToken ||
        !fresh.clientId
      ) {
        if (fresh.status === "connected") {
          await tx.chatGPTPlanConnection.update({
            where: { providerId: opts.providerId },
            data: {
              status: "needs_reconnect",
              accessToken: null,
              refreshToken: null,
              idToken: null,
              accessTokenExpiresAt: null,
            },
          });
        }
        return {
          kind: "error",
          error: new PlanError("reauthorization_required"),
        } as const;
      }
      const freshAccess = decryptOptional(fresh.accessToken);
      if (
        freshAccess &&
        fresh.accessTokenExpiresAt &&
        fresh.accessTokenExpiresAt.getTime() > Date.now() + minValidMs
      ) {
        return { kind: "token", token: freshAccess } as const;
      }
      const clientId = decryptOptional(fresh.clientId);
      const refreshToken = decryptOptional(fresh.refreshToken);
      if (!clientId || !refreshToken) {
        return {
          kind: "error",
          error: new PlanError("reauthorization_required"),
        } as const;
      }
      const outcome = await refreshTokens({
        endpoints,
        clientId,
        refreshToken,
      });
      if (outcome.kind === "keep") {
        return {
          kind: "error",
          error: new PlanError("temporary", {
            code: outcome.code,
            status: outcome.status,
          }),
        } as const;
      }
      if (outcome.kind === "terminal") {
        await tx.chatGPTPlanConnection.update({
          where: { providerId: opts.providerId },
          data: {
            status: "needs_reconnect",
            accessToken: null,
            refreshToken: null,
            idToken: null,
            accessTokenExpiresAt: null,
            scopes: [],
          },
        });
        return { kind: "terminal", code: outcome.code } as const;
      }
      await tx.chatGPTPlanConnection.update({
        where: { providerId: opts.providerId },
        data: {
          status: "connected",
          accessToken: encryptSecret(outcome.accessToken),
          refreshToken: encryptSecret(outcome.refreshToken),
          ...(outcome.idToken
            ? { idToken: encryptSecret(outcome.idToken) }
            : {}),
          accessTokenExpiresAt: new Date(Date.now() + outcome.expiresIn * 1000),
          ...(outcome.scopes.length > 0 ? { scopes: outcome.scopes } : {}),
        },
      });
      return { kind: "token", token: outcome.accessToken } as const;
    }, TX_OPTIONS);
  } catch {
    throw new PlanError(
      "temporary",
      "Could not save refreshed ChatGPT plan credentials. Try again, or reconnect the connection in Settings → AI."
    );
  }

  if (result.kind === "error") throw result.error;
  if (result.kind === "terminal") {
    throw new PlanError("reauthorization_required");
  }
  return result.token;
}

export async function disconnectPlanConnection(opts: {
  userId: string;
  providerId: string;
  endpoints?: PlanEndpoints;
}): Promise<{ confirmed: boolean; message: string }> {
  const provider = await prisma.aIProvider.findFirst({
    where: { id: opts.providerId, userId: opts.userId, kind: CHATGPT_PLAN_KIND },
    include: { planConnection: true },
  });
  if (!provider) throw new Error("Provider not found");
  const conn = provider.planConnection;
  const endpoints = opts.endpoints ?? resolvePlanEndpoints();

  const initialRefresh = decryptOptional(conn?.refreshToken);
  const initialClientId = decryptOptional(conn?.clientId);
  // A stored token that cannot be decrypted cannot be revoked either.
  let confirmed = Boolean(initialRefresh) || !conn?.refreshToken;
  if (initialRefresh) {
    if (initialClientId) {
      const revocation = await revokeRefreshToken({
        endpoints,
        clientId: initialClientId,
        refreshToken: initialRefresh,
      });
      confirmed = revocation.confirmed;
    } else {
      confirmed = false;
    }
  }

  // Capture the latest token while holding the lock (a refresh may have
  // rotated it while the first revocation was in flight), then clear local
  // tokens. Any captured replacement is revoked after the lock is released.
  let replacement: { refreshToken: string; clientId: string } | null = null;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${opts.providerId} FOR UPDATE`;
    const stillThere = await tx.aIProvider.findFirst({
      where: { id: opts.providerId, userId: opts.userId, kind: CHATGPT_PLAN_KIND },
      select: { id: true },
    });
    if (!stillThere) return;
    const row = await tx.chatGPTPlanConnection.findUnique({
      where: { providerId: opts.providerId },
    });
    if (!row) return;
    const latestRefresh = decryptOptional(row.refreshToken);
    const latestClientId =
      decryptOptional(row.clientId) ?? initialClientId ?? null;
    if (
      latestRefresh &&
      latestClientId &&
      (latestRefresh !== initialRefresh || !initialClientId)
    ) {
      replacement = { refreshToken: latestRefresh, clientId: latestClientId };
    }
    await tx.chatGPTPlanConnection.update({
      where: { providerId: opts.providerId },
      data: {
        status: "disconnected",
        accessToken: null,
        refreshToken: null,
        idToken: null,
        accessTokenExpiresAt: null,
        scopes: [],
        pendingSignIn: null,
        pendingExpiresAt: null,
        scheduledUseAllowedAt: null,
        briefingNoticeReasons: [],
        revision: { increment: 1 },
      },
    });
  }, TX_OPTIONS);

  if (replacement) {
    const revocation = await revokeRefreshToken({
      endpoints,
      clientId: (replacement as { refreshToken: string; clientId: string }).clientId,
      refreshToken: (replacement as { refreshToken: string; clientId: string })
        .refreshToken,
    });
    confirmed = confirmed && revocation.confirmed;
  }

  return {
    confirmed,
    message: confirmed
      ? "Disconnected from ChatGPT. Your registration and models were kept."
      : "Local ChatGPT plan tokens were removed, but the authorization could not be revoked. Disconnect Feed2040 in your ChatGPT settings if it still has access.",
  };
}

export async function readPlanConnectionSecrets(userId: string, providerId: string): Promise<{
  status: string;
  clientId: string | null;
  refreshToken: string | null;
  subject: string | null;
} | null> {
  const provider = await prisma.aIProvider.findFirst({
    where: { id: providerId, userId, kind: CHATGPT_PLAN_KIND },
    include: { planConnection: true },
  });
  if (!provider?.planConnection) return null;
  const conn = provider.planConnection;
  return {
    status: conn.status,
    clientId: decryptOptional(conn.clientId),
    refreshToken: decryptOptional(conn.refreshToken),
    subject: decryptOptional(conn.subject),
  };
}

export async function readPendingAuthorizeContext(
  userId: string,
  providerId: string
): Promise<{
  pending: PendingSignInData;
  clientId: string | null;
  idToken: string | null;
  hostId: string;
} | null> {
  const provider = await prisma.aIProvider.findFirst({
    where: { id: providerId, userId, kind: CHATGPT_PLAN_KIND },
    include: { planConnection: true },
  });
  const conn = provider?.planConnection;
  if (!conn) return null;
  const pending = parsePending(conn.pendingSignIn);
  if (!pending) return null;
  if (
    pending.expiresAt <= Date.now() ||
    (conn.pendingExpiresAt && conn.pendingExpiresAt.getTime() <= Date.now())
  ) {
    return null;
  }
  if (!conn.hostId) return null;
  return {
    pending,
    clientId: decryptOptional(conn.clientId),
    idToken: decryptOptional(conn.idToken),
    hostId: conn.hostId,
  };
}
