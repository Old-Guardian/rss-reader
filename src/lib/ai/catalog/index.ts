import { prisma } from "@/lib/prisma";
import snapshotJson from "./snapshot.json";
import {
  FIRST_PARTY_PROVIDERS,
  MODELS_DEV_API_URL,
  trimModelCatalog,
  type CatalogModelEntry,
  type ModelCatalog,
} from "./trim";

export type ProviderKind =
  | "openai"
  | "anthropic"
  | "openai-compatible"
  | "chatgpt-plan";
export type ReasoningStyle = "effort" | "budget" | "toggle" | null;

export interface ModelCapabilities {
  contextLength: number | null;
  maxOutput: number | null;
  reasoningStyle: ReasoningStyle;
  effortValues: string[];
  supportsTools: boolean;
}

export const MODEL_CATALOG_SETTING_KEY = "modelCatalog";
const CACHE_TTL_MS = 5 * 60 * 1000;

const BUNDLED_SNAPSHOT = snapshotJson as unknown as ModelCatalog;

let runtimeCatalogCache: { catalog: ModelCatalog; loadedAt: number } | null = null;

export function invalidateCatalogCache(): void {
  runtimeCatalogCache = null;
}

async function getActiveCatalog(): Promise<ModelCatalog> {
  const now = Date.now();
  if (runtimeCatalogCache && now - runtimeCatalogCache.loadedAt < CACHE_TTL_MS) {
    return runtimeCatalogCache.catalog;
  }

  try {
    const row = await prisma.appSettings.findUnique({
      where: { key: MODEL_CATALOG_SETTING_KEY },
      select: { value: true },
    });
    if (row?.value) {
      const parsed = JSON.parse(row.value) as ModelCatalog;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        runtimeCatalogCache = { catalog: parsed, loadedAt: now };
        return parsed;
      }
    }
  } catch (err) {
    console.warn("[ModelCatalog] Failed to load runtime catalog, falling back to snapshot:", err);
  }

  runtimeCatalogCache = { catalog: BUNDLED_SNAPSHOT, loadedAt: now };
  return BUNDLED_SNAPSHOT;
}

function normalizeBaseUrl(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, "");
}

function stripTrailingV1(url: string): string {
  return url.replace(/\/v1$/, "");
}

function entryToCapabilities(entry: CatalogModelEntry): ModelCapabilities {
  const contextLength = entry.limit?.context ?? null;
  const maxOutput = entry.limit?.output ?? null;
  const supportsTools = Boolean(entry.tool_call);

  if (!entry.reasoning) {
    return {
      contextLength,
      maxOutput,
      reasoningStyle: null,
      effortValues: [],
      supportsTools,
    };
  }

  const options = entry.reasoning_options;
  if (Array.isArray(options) && options.length > 0) {
    const effortOpt = options.find((o) => o.type === "effort");
    const hasToggle = options.some((o) => o.type === "toggle");
    if (effortOpt && effortOpt.type === "effort") {
      const values = [...effortOpt.values];
      // Models that support both toggle and effort (e.g. Claude 4.6, DeepSeek V4)
      // can turn reasoning off even if "none" isn't listed in effort values.
      if (hasToggle && !values.includes("none")) {
        values.unshift("none");
      }
      return {
        contextLength,
        maxOutput,
        reasoningStyle: "effort",
        effortValues: values,
        supportsTools,
      };
    }

    if (options.some((o) => o.type === "budget_tokens")) {
      return {
        contextLength,
        maxOutput,
        reasoningStyle: "budget",
        effortValues: [],
        supportsTools,
      };
    }

    if (hasToggle) {
      return {
        contextLength,
        maxOutput,
        reasoningStyle: "toggle",
        effortValues: [],
        supportsTools,
      };
    }
  }

  // Model marks reasoning=true without structured reasoning_options
  return {
    contextLength,
    maxOutput,
    reasoningStyle: "toggle",
    effortValues: [],
    supportsTools,
  };
}

function findEntryInCatalog(
  catalog: ModelCatalog,
  kind: ProviderKind,
  baseUrl: string | null | undefined,
  modelId: string
): CatalogModelEntry | null {
  if (kind === "openai" || kind === "chatgpt-plan") {
    return catalog.openai?.models?.[modelId] ?? null;
  }
  if (kind === "anthropic") {
    return catalog.anthropic?.models?.[modelId] ?? null;
  }

  // openai-compatible: match provider `api` URL first, then exact ID in first-party providers
  if (baseUrl) {
    const norm = normalizeBaseUrl(baseUrl);
    const normNoV1 = stripTrailingV1(norm);
    for (const provider of Object.values(catalog)) {
      if (!provider.api) continue;
      const pNorm = normalizeBaseUrl(provider.api);
      if (pNorm === norm || stripTrailingV1(pNorm) === normNoV1) {
        const hit = provider.models?.[modelId];
        if (hit) return hit;
      }
    }
  }

  for (const providerId of FIRST_PARTY_PROVIDERS) {
    const hit = catalog[providerId]?.models?.[modelId];
    if (hit) return hit;
  }

  return null;
}

/**
 * Look up model capabilities from the runtime catalog (AppSettings.modelCatalog),
 * falling back to the bundled snapshot.json.
 */
export async function lookupCapabilities(
  kind: ProviderKind,
  baseUrl: string | null | undefined,
  modelId: string
): Promise<ModelCapabilities | null> {
  const trimmedId = modelId.trim();
  if (!trimmedId) return null;

  const catalog = await getActiveCatalog();
  let entry = findEntryInCatalog(catalog, kind, baseUrl, trimmedId);

  // If the runtime catalog didn't have it, still check the bundled snapshot
  if (!entry && catalog !== BUNDLED_SNAPSHOT) {
    entry = findEntryInCatalog(BUNDLED_SNAPSHOT, kind, baseUrl, trimmedId);
  }

  return entry ? entryToCapabilities(entry) : null;
}

/**
 * Fetch the full models.dev catalog, trim to supported fields, and store it in
 * AppSettings.modelCatalog. Intended for the daily cleanup cron.
 */
export async function refreshModelCatalog(): Promise<{
  updated: boolean;
  providers?: number;
  models?: number;
}> {
  try {
    const res = await fetch(MODELS_DEV_API_URL, {
      signal: AbortSignal.timeout(10_000),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }

    const raw = await res.json();
    const trimmed = trimModelCatalog(raw);
    const providers = Object.keys(trimmed).length;
    if (providers === 0) {
      throw new Error("Trimmed catalog is empty");
    }

    const models = Object.values(trimmed).reduce(
      (sum, p) => sum + Object.keys(p.models).length,
      0
    );

    await prisma.appSettings.upsert({
      where: { key: MODEL_CATALOG_SETTING_KEY },
      create: { key: MODEL_CATALOG_SETTING_KEY, value: JSON.stringify(trimmed) },
      update: { value: JSON.stringify(trimmed) },
    });

    invalidateCatalogCache();
    console.log(`[ModelCatalog] Updated (${providers} providers, ${models} models)`);
    return { updated: true, providers, models };
  } catch (err) {
    console.error("[ModelCatalog] Failed to refresh from models.dev:", err);
    return { updated: false };
  }
}
