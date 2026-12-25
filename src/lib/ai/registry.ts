import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { prisma } from "@/lib/prisma";
import { decryptSecret, maskSecret } from "@/lib/settings";
import type { ProviderKind, ReasoningStyle } from "./catalog";
import {
  effortToProviderOptions,
  resolveEffort,
  type EffortLevel,
} from "./effort";
import { ensureRegistry, resolveServerCredentials } from "./legacy-migration";
import { effectiveProviderKind } from "./provider-kind";
import { buildOpenCodeHeaders, createOpenCodeFetch } from "./opencode-headers";
import { createPlanLanguageModel } from "./chatgpt-plan/model";
import { assertPlanConnectionUsable } from "./chatgpt-plan/service";
import { CHATGPT_PLAN_KIND } from "./chatgpt-plan/config";
import { PlanError, unwrapPlanError } from "./chatgpt-plan/errors";
import { buildPlanConnectionDTO, type PlanConnectionDTO } from "./chatgpt-plan/status";

export type AITask = "chat" | "summary" | "translation" | "briefing" | "suggestions";

export const AI_TASKS: readonly AITask[] = [
  "chat",
  "summary",
  "translation",
  "briefing",
  "suggestions",
];

export interface AIModelDTO {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string | null;
  contextLength: number | null;
  maxOutput: number | null;
  reasoningStyle: ReasoningStyle;
  effortValues: string[];
  supportsTools: boolean;
  capabilitySource: string;
  defaultEffort: string;
  available: boolean;
}

export interface AIProviderDTO {
  id: string;
  name: string;
  kind: ProviderKind;
  source: "user" | "server";
  baseUrl: string | null;
  hasApiKey: boolean;
  apiKeyMask: string | null;
  serverConfigured: boolean;
  models: AIModelDTO[];
  plan?: PlanConnectionDTO | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AIProviderRecord {
  id: string;
  userId: string;
  name: string;
  kind: string;
  source: string;
  baseUrl: string | null;
  apiKey: string | null;
}

export interface AIModelRecord {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string | null;
  contextLength: number | null;
  maxOutput: number | null;
  reasoningStyle: string | null;
  effortValues: string[];
  supportsTools: boolean;
  capabilitySource: string;
  defaultEffort: string;
  available: boolean;
  provider: AIProviderRecord;
}

export interface ResolvedTaskModel {
  model: LanguageModel;
  record: AIModelRecord;
  effectiveKind: ProviderKind;
  label: string;
  effort: EffortLevel | null;
  providerOptions: Record<string, Record<string, unknown>> | undefined;
}

function safeDecryptKey(ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null;
  try {
    return decryptSecret(ciphertext);
  } catch {
    return null;
  }
}

export async function listProviders(userId: string): Promise<AIProviderDTO[]> {
  await ensureRegistry(userId);

  const [rows, serverOpenAI, serverAnthropic, userCount] = await Promise.all([
    prisma.aIProvider.findMany({
      where: { userId },
      include: {
        models: {
          orderBy: [{ displayName: "asc" }, { modelId: "asc" }],
        },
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
      orderBy: [{ source: "asc" }, { createdAt: "asc" }],
    }),
    resolveServerCredentials("openai"),
    resolveServerCredentials("anthropic"),
    prisma.user.count(),
  ]);

  return rows.map((p) => {
    const isServer = p.source === "server";
    const decrypted = isServer ? null : safeDecryptKey(p.apiKey);
    const serverConfigured = isServer
      ? p.kind === "openai"
        ? serverOpenAI.configured
        : p.kind === "anthropic"
          ? serverAnthropic.configured
          : false
      : true;

    return {
      id: p.id,
      name: p.name,
      kind: p.kind as ProviderKind,
      source: isServer ? "server" : "user",
      baseUrl: p.baseUrl,
      hasApiKey: isServer ? serverConfigured : Boolean(p.apiKey),
      apiKeyMask: isServer ? null : maskSecret(decrypted),
      serverConfigured,
      models: p.models.map((m) => ({
        id: m.id,
        providerId: m.providerId,
        modelId: m.modelId,
        displayName: m.displayName,
        contextLength: m.contextLength,
        maxOutput: m.maxOutput,
        reasoningStyle: (m.reasoningStyle as ReasoningStyle) ?? null,
        effortValues: m.effortValues,
        supportsTools: m.supportsTools,
        capabilitySource: m.capabilitySource,
        defaultEffort: m.defaultEffort,
        available: m.available,
      })),
      ...(p.kind === CHATGPT_PLAN_KIND
        ? { plan: buildPlanConnectionDTO(p.planConnection, userCount) }
        : {}),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  });
}

async function resolveProviderRuntime(
  providerRecord: AIProviderRecord,
  modelId: string,
  conversationId?: string | null
): Promise<{ model: LanguageModel; effectiveKind: ProviderKind }> {
  const storedKind = providerRecord.kind as ProviderKind;

  let apiKey: string | null = null;
  let baseUrl: string | null = providerRecord.baseUrl || null;

  if (providerRecord.source === "server") {
    if (storedKind === "openai" || storedKind === "anthropic") {
      const creds = await resolveServerCredentials(storedKind);
      if (!creds.configured) {
        throw new Error(`Server default provider (${storedKind}) is not configured`);
      }
      apiKey = creds.apiKey;
      baseUrl = creds.baseUrl;
    } else {
      throw new Error(`Unsupported server provider kind: ${storedKind}`);
    }
  } else {
    apiKey = safeDecryptKey(providerRecord.apiKey);
  }

  const kind = effectiveProviderKind(storedKind, providerRecord.source, baseUrl);

  if (kind === "chatgpt-plan") {
    if (providerRecord.source === "server") {
      throw new PlanError("reauthorization_required");
    }
    const modelRow = await prisma.aIModel.findUnique({
      where: {
        providerId_modelId: {
          providerId: providerRecord.id,
          modelId,
        },
      },
      select: { available: true },
    });
    if (modelRow && !modelRow.available) {
      throw new PlanError("model_unavailable");
    }
    await assertPlanConnectionUsable(providerRecord.userId, providerRecord.id);
    const model = createPlanLanguageModel({
      userId: providerRecord.userId,
      providerId: providerRecord.id,
      modelId,
    });
    return { model, effectiveKind: kind };
  }

  if (kind === "openai") {
    const headers = buildOpenCodeHeaders(baseUrl, conversationId);
    const provider = createOpenAI({
      apiKey: apiKey || "ollama",
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      ...(headers
        ? { headers, fetch: createOpenCodeFetch(headers) }
        : {}),
    });
    return { model: provider(modelId), effectiveKind: kind };
  }

  if (kind === "anthropic") {
    if (!apiKey) {
      throw new Error(`API key is missing for provider "${providerRecord.name}"`);
    }
    const headers = buildOpenCodeHeaders(baseUrl, conversationId);
    const provider = createAnthropic({
      apiKey,
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      ...(headers
        ? { headers, fetch: createOpenCodeFetch(headers) }
        : {}),
    });
    return { model: provider(modelId), effectiveKind: kind };
  }

  // openai-compatible
  if (!baseUrl) {
    throw new Error(`Base URL is required for provider "${providerRecord.name}"`);
  }
  const headers = buildOpenCodeHeaders(baseUrl, conversationId);
  const provider = createOpenAICompatible({
    name: "compat",
    baseURL: baseUrl,
    apiKey: apiKey || "ollama",
    ...(headers
      ? { headers, fetch: createOpenCodeFetch(headers) }
      : {}),
  });
  return { model: provider(modelId), effectiveKind: kind };
}

/**
 * Construct an AI SDK LanguageModel for a provider record and model ID.
 * Server providers pull live credentials from AppSettings / env (I1).
 */
export async function getLanguageModel(
  providerRecord: AIProviderRecord,
  modelId: string
): Promise<LanguageModel> {
  const { model } = await resolveProviderRuntime(providerRecord, modelId);
  return model;
}

export class AIModelNotFoundError extends Error {
  constructor() {
    super("Model not found");
    this.name = "AIModelNotFoundError";
  }
}

interface TaskModelSelection {
  record: AIModelRecord;
  requestedEffort: string | null;
}

async function selectTaskModel(
  userId: string,
  task: AITask
): Promise<TaskModelSelection | null> {
  const settings = await prisma.aITaskSetting.findMany({
    where: {
      userId,
      task: task === "chat" ? "chat" : { in: [task, "chat"] },
    },
    include: {
      model: {
        include: { provider: true },
      },
    },
  });

  const taskSetting = settings.find((s) => s.task === task) ?? null;
  const chatSetting = settings.find((s) => s.task === "chat") ?? null;

  let record: AIModelRecord | null = null;
  let requestedEffort: string | null = null;

  if (taskSetting?.model) {
    record = taskSetting.model;
    requestedEffort = taskSetting.effort ?? record.defaultEffort;
  } else if (chatSetting?.model) {
    record = chatSetting.model;
    requestedEffort = taskSetting?.effort ?? chatSetting.effort ?? record.defaultEffort;
  } else {
    // Fallback to the first enabled model for this user
    record = await prisma.aIModel.findFirst({
      where: { provider: { userId } },
      include: { provider: true },
      orderBy: [{ provider: { source: "asc" } }, { createdAt: "asc" }],
    });
    requestedEffort = taskSetting?.effort ?? record?.defaultEffort ?? null;
  }

  if (!record) return null;

  return { record, requestedEffort };
}

async function resolveModelSelection(
  selection: TaskModelSelection,
  conversationId?: string | null
): Promise<ResolvedTaskModel> {
  const { record, requestedEffort } = selection;
  if (record.provider.kind === CHATGPT_PLAN_KIND && !record.available) {
    throw new PlanError("model_unavailable");
  }
  const { model, effectiveKind } = await resolveProviderRuntime(
    record.provider,
    record.modelId,
    conversationId
  );
  const effort = resolveEffort(record, requestedEffort);
  const providerOptions = effortToProviderOptions(effectiveKind, record, effort);

  return {
    model,
    record,
    effectiveKind,
    label: `${record.provider.name} / ${record.modelId}`,
    effort,
    providerOptions,
  };
}

/**
 * Resolve the model and effort setting for a task.
 * Fallback order: task setting -> "chat" setting -> first enabled model.
 */
export async function resolveTaskModel(
  userId: string,
  task: AITask,
  options: { conversationId?: string | null } = {}
): Promise<ResolvedTaskModel | null> {
  await ensureRegistry(userId);
  const selection = await selectTaskModel(userId, task);
  if (!selection) return null;
  return resolveModelSelection(selection, options.conversationId);
}

/**
 * Resolve an explicit model for chat (optionally with an effort level).
 * Falls back to the "chat" task model when no modelId is given. Throws
 * AIModelNotFoundError when the model does not exist or belongs to another user.
 */
export async function resolveChatModel(
  userId: string,
  options: {
    modelId?: string;
    effort?: EffortLevel;
    conversationId?: string | null;
  } = {}
): Promise<ResolvedTaskModel | null> {
  if (!options.modelId) {
    return resolveTaskModel(userId, "chat", {
      conversationId: options.conversationId,
    });
  }

  await ensureRegistry(userId);
  const record = await prisma.aIModel.findFirst({
    where: { id: options.modelId, provider: { userId } },
    include: { provider: true },
  });
  if (!record) {
    throw new AIModelNotFoundError();
  }

  return resolveModelSelection(
    {
      record,
      requestedEffort: options.effort ?? record.defaultEffort,
    },
    options.conversationId
  );
}

export interface ChatModelPrecedenceOptions {
  manualModelId?: string;
  manualEffort?: EffortLevel;
  lastReply?: { modelId?: string | null; effort?: string | null };
  agentDefault?: { modelId?: string | null; effort?: string | null };
  conversationId?: string | null;
}

/**
 * Resolve chat model with precedence: manual choice > model of the
 * conversation's last reply > agent default > chat task default.
 * A missing or unusable fallback candidate is skipped. An explicitly requested
 * manual model that does not exist still throws AIModelNotFoundError.
 */
export async function resolveChatModelWithPrecedence(
  userId: string,
  options: ChatModelPrecedenceOptions
): Promise<ResolvedTaskModel | null> {
  if (options.manualModelId) {
    return resolveChatModel(userId, {
      modelId: options.manualModelId,
      effort: options.manualEffort,
      conversationId: options.conversationId,
    });
  }

  await ensureRegistry(userId);
  let lastError: unknown = null;

  const candidates: TaskModelSelection[] = [];
  const addCandidate = async (
    source: { modelId?: string | null; effort?: string | null } | undefined
  ) => {
    if (!source?.modelId) return;
    const record = await prisma.aIModel.findFirst({
      where: { id: source.modelId, provider: { userId } },
      include: { provider: true },
    });
    if (!record) return;
    candidates.push({
      record,
      requestedEffort: source.effort ?? record.defaultEffort,
    });
  };

  await addCandidate(options.lastReply);
  await addCandidate(options.agentDefault);

  for (const candidate of candidates) {
    try {
      return await resolveModelSelection(candidate, options.conversationId);
    } catch (err) {
      if (err instanceof PlanError || unwrapPlanError(err)) throw err;
      lastError = err;
    }
  }

  const chatSelection = await selectTaskModel(userId, "chat");
  if (!chatSelection) {
    if (lastError) throw lastError;
    return null;
  }
  try {
    return await resolveModelSelection(chatSelection, options.conversationId);
  } catch (err) {
    if (err instanceof PlanError || unwrapPlanError(err)) throw err;
    lastError = err;
  }
  if (lastError) throw lastError;
  return null;
}

/**
 * The effective default chat model and effort, using the same precedence as
 * resolveTaskModel(userId, "chat") without constructing a runtime client.
 */
export async function getChatModelDefault(
  userId: string
): Promise<{ modelId: string; effort: EffortLevel | null } | null> {
  await ensureRegistry(userId);
  const selection = await selectTaskModel(userId, "chat");
  if (!selection) return null;
  return {
    modelId: selection.record.id,
    effort: resolveEffort(selection.record, selection.requestedEffort),
  };
}

/**
 * Whether a task's effective default model (including the chat fallback) is a
 * ChatGPT plan model. Used to skip scheduled briefings without a DB/model call.
 */
export async function isTaskUsingPlanModel(
  userId: string,
  task: AITask
): Promise<boolean> {
  await ensureRegistry(userId);
  const selection = await selectTaskModel(userId, task);
  return selection?.record.provider.kind === CHATGPT_PLAN_KIND;
}

/**
 * Tasks and agents whose effective model belongs to the given provider and
 * would move to another model if the provider were removed.
 */
export async function getTasksAndAgentsAffectedByProvider(
  userId: string,
  providerId: string
): Promise<{
  tasks: AITask[];
  agents: Array<{ id: string; name: string }>;
}> {
  await ensureRegistry(userId);
  const [settings, firstEnabled, agents] = await Promise.all([
    prisma.aITaskSetting.findMany({
      where: { userId },
      include: { model: { include: { provider: true } } },
    }),
    prisma.aIModel.findFirst({
      where: { provider: { userId } },
      include: { provider: true },
      orderBy: [{ provider: { source: "asc" } }, { createdAt: "asc" }],
    }),
    prisma.agent.findMany({
      where: { userId, model: { providerId } },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const byTask = new Map(settings.map((s) => [s.task, s]));
  const chatSetting = byTask.get("chat");
  const fallbackProviderId = chatSetting?.model?.provider.id ?? firstEnabled?.provider.id ?? null;
  const tasks: AITask[] = [];
  for (const task of AI_TASKS) {
    const row = byTask.get(task);
    const effectiveProviderId =
      row?.model?.provider.id ??
      (task === "chat" ? firstEnabled?.provider.id ?? null : fallbackProviderId);
    if (effectiveProviderId === providerId) tasks.push(task);
  }
  return { tasks, agents };
}
