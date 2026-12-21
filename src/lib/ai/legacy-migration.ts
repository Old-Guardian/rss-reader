import { prisma } from "@/lib/prisma";
import { getAppSetting, SETTING_KEYS } from "@/lib/settings";
import { lookupCapabilities, type ProviderKind } from "./catalog";
import { availableEfforts } from "./effort";

export interface ServerCredentials {
  apiKey: string | null;
  baseUrl: string | null;
  configured: boolean;
}

/**
 * Resolve instance-level / env credentials for a server default provider (I1).
 * Never copied into the DB so admin env changes take effect immediately.
 */
export async function resolveServerCredentials(
  kind: "openai" | "anthropic"
): Promise<ServerCredentials> {
  if (kind === "openai") {
    const apiKey =
      (await getAppSetting(SETTING_KEYS.OPENAI_API_KEY)) ||
      process.env.OPENAI_API_KEY ||
      null;
    const baseUrl = process.env.OPENAI_BASE_URL || null;
    return {
      apiKey,
      baseUrl,
      configured: Boolean(apiKey || baseUrl),
    };
  }

  const apiKey =
    (await getAppSetting(SETTING_KEYS.ANTHROPIC_API_KEY)) ||
    process.env.ANTHROPIC_API_KEY ||
    null;
  return {
    apiKey,
    baseUrl: null,
    configured: Boolean(apiKey),
  };
}

/**
 * Ensure `source = "server"` provider rows exist for any server-configured
 * credentials (I2). Existing rows are never deleted if credentials are later
 * removed; they render as "not configured on server".
 */
export async function ensureServerProviders(userId: string): Promise<{
  openaiId: string | null;
  anthropicId: string | null;
}> {
  const [existing, openaiCreds, anthropicCreds] = await Promise.all([
    prisma.aIProvider.findMany({
      where: { userId, source: "server" },
      select: { id: true, kind: true },
    }),
    resolveServerCredentials("openai"),
    resolveServerCredentials("anthropic"),
  ]);

  let openaiId = existing.find((p) => p.kind === "openai")?.id ?? null;
  let anthropicId = existing.find((p) => p.kind === "anthropic")?.id ?? null;

  if (!openaiId && openaiCreds.configured) {
    const created = await prisma.aIProvider.create({
      data: {
        userId,
        name: "Server Default (OpenAI)",
        kind: "openai",
        source: "server",
        baseUrl: null,
        apiKey: null,
      },
      select: { id: true },
    });
    openaiId = created.id;
  }

  if (!anthropicId && anthropicCreds.configured) {
    const created = await prisma.aIProvider.create({
      data: {
        userId,
        name: "Server Default (Anthropic)",
        kind: "anthropic",
        source: "server",
        baseUrl: null,
        apiKey: null,
      },
      select: { id: true },
    });
    anthropicId = created.id;
  }

  return { openaiId, anthropicId };
}

function isOfficialOpenAIBaseUrl(url: string | null | undefined): boolean {
  if (!url || !url.trim()) return true;
  try {
    const parsed = new URL(url.trim());
    return parsed.hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

function pickInitialDefaultEffort(caps: {
  reasoningStyle: string | null;
  effortValues: string[];
  maxOutput: number | null;
}): string {
  const efforts = availableEfforts(caps);
  if (efforts.length === 0) return "medium";
  if (efforts.includes("medium")) return "medium";
  if (efforts.includes("low")) return "low";
  return efforts[0];
}

/**
 * Lazily migrate legacy UserApiKeys and AISettings columns into the new
 * AIProvider / AIModel / AITaskSetting registry (I3, D13).
 *
 * Runs at most once per user (guarded by AISettings.registryMigratedAt inside
 * a transaction).
 */
export async function ensureRegistry(userId: string): Promise<void> {
  // Always ensure server default rows are synced when credentials are added.
  const serverIds = await ensureServerProviders(userId);

  const aiSettings = await prisma.aISettings.findUnique({
    where: { userId },
    select: {
      id: true,
      model: true,
      digestModel: true,
      registryMigratedAt: true,
    },
  });

  if (aiSettings?.registryMigratedAt) {
    return;
  }

  const legacyKeys = await prisma.userApiKeys.findUnique({
    where: { userId },
    select: {
      openaiApiKey: true,
      openaiBaseUrl: true,
      anthropicApiKey: true,
      anthropicBaseUrl: true,
    },
  });

  const hasLegacyOpenAI = Boolean(legacyKeys?.openaiApiKey || legacyKeys?.openaiBaseUrl);
  const hasLegacyAnthropic = Boolean(legacyKeys?.anthropicApiKey);
  const hasLegacyModels = Boolean(aiSettings?.model || aiSettings?.digestModel);

  // Determine the target provider kind/baseUrl to pre-fetch catalog capabilities
  // before entering the transaction.
  let openaiKind: ProviderKind = "openai";
  let openaiBaseUrl: string | null = null;
  if (hasLegacyOpenAI) {
    const official = isOfficialOpenAIBaseUrl(legacyKeys?.openaiBaseUrl);
    openaiKind = official ? "openai" : "openai-compatible";
    openaiBaseUrl = official ? null : legacyKeys?.openaiBaseUrl?.trim() || null;
  }

  const targetKindForModels: ProviderKind | null = hasLegacyOpenAI
    ? openaiKind
    : serverIds.openaiId
      ? "openai"
      : hasLegacyAnthropic
        ? "anthropic"
        : serverIds.anthropicId
          ? "anthropic"
          : null;

  const targetBaseUrlForModels = hasLegacyOpenAI
    ? openaiBaseUrl
    : serverIds.openaiId
      ? process.env.OPENAI_BASE_URL || null
      : hasLegacyAnthropic
        ? legacyKeys?.anthropicBaseUrl || null
        : null;

  const chatModelId = aiSettings?.model?.trim() || null;
  const digestModelId = aiSettings?.digestModel?.trim() || null;

  const shouldSeedModels =
    Boolean(targetKindForModels) &&
    (hasLegacyOpenAI || hasLegacyAnthropic || hasLegacyModels) &&
    Boolean(chatModelId || digestModelId);

  const [chatCaps, digestCaps] = shouldSeedModels
    ? await Promise.all([
        chatModelId && targetKindForModels
          ? lookupCapabilities(targetKindForModels, targetBaseUrlForModels, chatModelId)
          : null,
        digestModelId && digestModelId !== chatModelId && targetKindForModels
          ? lookupCapabilities(targetKindForModels, targetBaseUrlForModels, digestModelId)
          : null,
      ])
    : [null, null];

  await prisma.$transaction(async (tx) => {
    // Re-check inside transaction to avoid concurrent double migration
    const current = await tx.aISettings.findUnique({
      where: { userId },
      select: { registryMigratedAt: true },
    });
    if (current?.registryMigratedAt) return;

    let primaryOpenAIProviderId: string | null = null;
    let legacyAnthropicProviderId: string | null = null;

    if (hasLegacyOpenAI) {
      const created = await tx.aIProvider.create({
        data: {
          userId,
          name: openaiKind === "openai" ? "OpenAI" : "OpenAI Compatible",
          kind: openaiKind,
          source: "user",
          baseUrl: openaiBaseUrl,
          // Copy ciphertext directly without re-encrypting
          apiKey: legacyKeys?.openaiApiKey ?? null,
        },
        select: { id: true },
      });
      primaryOpenAIProviderId = created.id;
    }

    if (hasLegacyAnthropic) {
      const created = await tx.aIProvider.create({
        data: {
          userId,
          name: "Anthropic",
          kind: "anthropic",
          source: "user",
          baseUrl: legacyKeys?.anthropicBaseUrl?.trim() || null,
          // Copy ciphertext directly without re-encrypting
          apiKey: legacyKeys?.anthropicApiKey ?? null,
        },
        select: { id: true },
      });
      legacyAnthropicProviderId = created.id;
    }

    const targetProviderId =
      primaryOpenAIProviderId ??
      serverIds.openaiId ??
      legacyAnthropicProviderId ??
      serverIds.anthropicId ??
      null;

    if (shouldSeedModels && targetProviderId) {
      const upsertModel = async (
        modelId: string,
        caps: Awaited<ReturnType<typeof lookupCapabilities>>
      ) => {
        const defaultEffort = caps
          ? pickInitialDefaultEffort(caps)
          : "medium";
        return tx.aIModel.upsert({
          where: {
            providerId_modelId: { providerId: targetProviderId, modelId },
          },
          create: {
            providerId: targetProviderId,
            modelId,
            contextLength: caps?.contextLength ?? null,
            maxOutput: caps?.maxOutput ?? null,
            reasoningStyle: caps?.reasoningStyle ?? null,
            effortValues: caps?.effortValues ?? [],
            supportsTools: caps?.supportsTools ?? false,
            capabilitySource: "catalog",
            defaultEffort,
          },
          update: {},
          select: { id: true },
        });
      };

      const chatModelRow = chatModelId
        ? await upsertModel(chatModelId, chatCaps)
        : null;
      const digestModelRow = digestModelId
        ? digestModelId === chatModelId && chatModelRow
          ? chatModelRow
          : await upsertModel(digestModelId, digestCaps)
        : null;

      // D13: legacy model -> chat, summary, translation; legacy digestModel -> briefing
      if (chatModelRow) {
        for (const task of ["chat", "summary", "translation"] as const) {
          await tx.aITaskSetting.upsert({
            where: { userId_task: { userId, task } },
            create: { userId, task, modelId: chatModelRow.id, effort: null },
            update: {},
          });
        }
      }

      const briefingModelId = digestModelRow?.id ?? chatModelRow?.id ?? null;
      if (briefingModelId) {
        await tx.aITaskSetting.upsert({
          where: { userId_task: { userId, task: "briefing" } },
          create: { userId, task: "briefing", modelId: briefingModelId, effort: null },
          update: {},
        });
      }
    }

    await tx.aISettings.upsert({
      where: { userId },
      create: { userId, registryMigratedAt: new Date() },
      update: { registryMigratedAt: new Date() },
    });
  });
}
