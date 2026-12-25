import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { decryptSecret, maskSecret } from "@/lib/settings";
import { validateApiBaseUrl } from "@/lib/utils/url-validator";
import { resolveServerCredentials } from "@/lib/ai/legacy-migration";
import type { AIProviderDTO } from "@/lib/ai/registry";
import type { ProviderKind, ReasoningStyle } from "@/lib/ai/catalog";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { buildPlanConnectionDTO } from "@/lib/ai/chatgpt-plan/status";

export const providerKindSchema = z.enum([
  "openai",
  "anthropic",
  "openai-compatible",
  "chatgpt-plan",
]);

export const effortSchema = z.enum(["off", "low", "medium", "high"]);

export const reasoningStyleSchema = z
  .enum(["effort", "budget", "toggle"])
  .nullable();

export function normalizeBaseUrlInput(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed || null;
}

export function validateBaseUrlOrError(url: string): string | null {
  const result = validateApiBaseUrl(url);
  return result.valid ? null : result.error || "Invalid base URL";
}

export function extractModelIds(data: unknown): string[] {
  if (!data || typeof data !== "object") return [];
  const obj = data as { data?: unknown; models?: unknown };

  if (Array.isArray(obj.data)) {
    return obj.data
      .map((m) => (m && typeof m === "object" ? (m as { id?: unknown }).id : null))
      .filter((id): id is string => typeof id === "string")
      .sort();
  }

  if (Array.isArray(obj.models)) {
    return obj.models
      .map((m) =>
        typeof m === "string"
          ? m
          : m && typeof m === "object"
            ? (m as { id?: unknown }).id
            : null
      )
      .filter((id): id is string => typeof id === "string")
      .sort();
  }

  return [];
}

function safeDecrypt(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return decryptSecret(value);
  } catch {
    return null;
  }
}

export async function serializeProvider(provider: {
  id: string;
  userId: string;
  name: string;
  kind: string;
  source: string;
  baseUrl: string | null;
  apiKey: string | null;
  createdAt: Date;
  updatedAt: Date;
  models: Array<{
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
  }>;
}): Promise<AIProviderDTO> {
  const isServer = provider.source === "server";
  const serverConfigured = isServer
    ? provider.kind === "openai" || provider.kind === "anthropic"
      ? (await resolveServerCredentials(provider.kind)).configured
      : false
    : true;
  const decrypted = isServer ? null : safeDecrypt(provider.apiKey);

  let plan: AIProviderDTO["plan"] = undefined;
  if (provider.kind === CHATGPT_PLAN_KIND) {
    const [connection, userCount] = await Promise.all([
      prisma.chatGPTPlanConnection.findUnique({
        where: { providerId: provider.id },
        select: {
          status: true,
          clientId: true,
          accessToken: true,
          refreshToken: true,
          pendingSignIn: true,
          pendingExpiresAt: true,
          scheduledUseAllowedAt: true,
        },
      }),
      prisma.user.count(),
    ]);
    plan = buildPlanConnectionDTO(connection, userCount);
  }

  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind as ProviderKind,
    source: isServer ? "server" : "user",
    baseUrl: provider.baseUrl,
    hasApiKey: isServer ? serverConfigured : Boolean(provider.apiKey),
    apiKeyMask: isServer ? null : maskSecret(decrypted),
    serverConfigured,
    models: provider.models.map((m) => ({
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
    ...(plan ? { plan } : {}),
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
  };
}
