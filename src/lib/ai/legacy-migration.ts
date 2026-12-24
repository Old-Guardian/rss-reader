import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAppSetting, SETTING_KEYS } from "@/lib/settings";
import { lookupCapabilities, type ProviderKind } from "./catalog";
import { availableEfforts } from "./effort";
import { effectiveProviderKind, isOfficialOpenAIBaseUrl } from "./provider-kind";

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

// The user row exists even before AISettings does. Serialize registry writes
// across processes without blocking foreign-key checks on unrelated user data.
export function withRegistryLock<T>(
  userId: string,
  run: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
    return run(tx);
  }, { isolationLevel: "ReadCommitted" });
}

async function readServerIds(db: Prisma.TransactionClient, userId: string) {
  const rows = await db.aIProvider.findMany({
    where: { userId, source: "server" },
    select: { id: true, kind: true },
  });
  return {
    openaiId: rows.find((p) => p.kind === "openai")?.id ?? null,
    anthropicId: rows.find((p) => p.kind === "anthropic")?.id ?? null,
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
    readServerIds(prisma, userId),
    resolveServerCredentials("openai"),
    resolveServerCredentials("anthropic"),
  ]);

  if (
    (!openaiCreds.configured || existing.openaiId) &&
    (!anthropicCreds.configured || existing.anthropicId)
  ) {
    return existing;
  }

  return withRegistryLock(userId, async (tx) => {
    // Another request may have created either provider while we waited.
    const ids = await readServerIds(tx, userId);
    const createServerProvider = async (kind: "openai" | "anthropic", name: string) => {
      const provider = await tx.aIProvider.create({
        data: { userId, name, kind, source: "server" },
        select: { id: true },
      });
      return provider.id;
    };

    if (openaiCreds.configured && !ids.openaiId) {
      ids.openaiId = await createServerProvider("openai", "Server Default (OpenAI)");
    }
    if (anthropicCreds.configured && !ids.anthropicId) {
      ids.anthropicId = await createServerProvider("anthropic", "Server Default (Anthropic)");
    }
    return ids;
  });
}

/**
 * Resolve the effective runtime provider kind, reading live server credentials
 * for server providers so env changes take effect without a DB update.
 */
export async function resolveEffectiveProviderKind(provider: {
  kind: string;
  source: string;
  baseUrl: string | null;
}): Promise<ProviderKind> {
  const kind = provider.kind as ProviderKind;
  if (kind === "openai" && provider.source === "server") {
    const creds = await resolveServerCredentials("openai");
    return effectiveProviderKind(kind, provider.source, creds.baseUrl);
  }
  return effectiveProviderKind(kind, provider.source, provider.baseUrl);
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

  // The legacy `model` / `digestModel` columns were only ever sent to the
  // OpenAI-compatible endpoint, and they default to OpenAI model IDs. Seed them
  // only under an OpenAI-family provider, never under Anthropic.
  const targetKindForModels: ProviderKind | null = hasLegacyOpenAI
    ? openaiKind
    : serverIds.openaiId
      ? effectiveProviderKind("openai", "server", process.env.OPENAI_BASE_URL || null)
      : null;

  const targetBaseUrlForModels = hasLegacyOpenAI
    ? openaiBaseUrl
    : serverIds.openaiId
      ? process.env.OPENAI_BASE_URL || null
      : null;

  const chatModelId = aiSettings?.model?.trim() || null;
  const digestModelId = aiSettings?.digestModel?.trim() || null;

  const shouldSeedModels =
    Boolean(targetKindForModels) &&
    (hasLegacyOpenAI || hasLegacyModels) &&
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

  await withRegistryLock(userId, async (tx) => {
    // Re-read after locking so we see the previous transaction’s completion marker.
    const current = await tx.aISettings.findUnique({
      where: { userId },
      select: { registryMigratedAt: true },
    });
    if (current?.registryMigratedAt) return;

    let primaryOpenAIProviderId: string | null = null;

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
      await tx.aIProvider.create({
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
    }

    const targetProviderId = primaryOpenAIProviderId ?? serverIds.openaiId ?? null;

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
      const defaults = chatModelRow
        ? ["chat", "summary", "translation"].map((task) => ({
            userId, task, modelId: chatModelRow.id,
          }))
        : [];
      const briefingModelId = digestModelRow?.id ?? chatModelRow?.id;
      if (briefingModelId) {
        defaults.push({ userId, task: "briefing", modelId: briefingModelId });
      }

      // Never overwrite a task setting saved independently of the migration.
      await tx.aITaskSetting.createMany({ data: defaults, skipDuplicates: true });
    }

    await tx.aISettings.upsert({
      where: { userId },
      create: { userId, registryMigratedAt: new Date() },
      update: { registryMigratedAt: new Date() },
    });
  });
}
