export type ReasoningOption =
  | { type: "effort"; values: string[] }
  | { type: "budget_tokens"; min?: number; max?: number }
  | { type: "toggle" };

export interface CatalogModelEntry {
  reasoning?: boolean;
  reasoning_options?: ReasoningOption[];
  tool_call?: boolean;
  limit?: {
    context?: number;
    output?: number;
  };
}

export interface CatalogProviderEntry {
  api?: string;
  models: Record<string, CatalogModelEntry>;
}

export type ModelCatalog = Record<string, CatalogProviderEntry>;

export const MODELS_DEV_API_URL = "https://models.dev/api.json";

/**
 * Providers included in the bundled offline snapshot (src/lib/ai/catalog/snapshot.json).
 * The daily cleanup cron refreshes all providers into AppSettings.modelCatalog.
 */
export const SNAPSHOT_PROVIDERS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "mistral",
  "xai",
  "openrouter",
  "groq",
  "cohere",
  "perplexity",
  "togetherai",
  "fireworks-ai",
  "alibaba",
  "zhipuai",
  "moonshotai",
  "siliconflow",
] as const;

/**
 * Search order when an OpenAI-compatible endpoint's base URL doesn't match a
 * catalog provider's `api` field directly.
 */
export const FIRST_PARTY_PROVIDERS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "mistral",
  "xai",
  "cohere",
  "perplexity",
  "alibaba",
  "zhipuai",
  "moonshotai",
] as const;

function trimReasoningOptions(raw: unknown): ReasoningOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ReasoningOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === "toggle") {
      out.push({ type: "toggle" });
    } else if (obj.type === "effort" && Array.isArray(obj.values)) {
      const values = obj.values.filter((v): v is string => typeof v === "string");
      if (values.length > 0) {
        out.push({ type: "effort", values });
      }
    } else if (obj.type === "budget_tokens") {
      const entry: { type: "budget_tokens"; min?: number; max?: number } = {
        type: "budget_tokens",
      };
      if (typeof obj.min === "number") entry.min = obj.min;
      if (typeof obj.max === "number") entry.max = obj.max;
      out.push(entry);
    }
  }
  return out.length > 0 ? out : undefined;
}

function trimModel(raw: unknown): CatalogModelEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const entry: CatalogModelEntry = {};

  if (typeof m.reasoning === "boolean") entry.reasoning = m.reasoning;
  const options = trimReasoningOptions(m.reasoning_options);
  if (options) entry.reasoning_options = options;
  if (typeof m.tool_call === "boolean") entry.tool_call = m.tool_call;

  if (m.limit && typeof m.limit === "object") {
    const l = m.limit as Record<string, unknown>;
    const limit: { context?: number; output?: number } = {};
    if (typeof l.context === "number" && Number.isFinite(l.context) && l.context > 0) {
      limit.context = Math.floor(l.context);
    }
    if (typeof l.output === "number" && Number.isFinite(l.output) && l.output > 0) {
      limit.output = Math.floor(l.output);
    }
    if (limit.context !== undefined || limit.output !== undefined) {
      entry.limit = limit;
    }
  }

  return entry;
}

/**
 * Strip the raw models.dev api.json down to the fields Feed2040 uses.
 * When `providerAllowlist` is provided, only those provider keys are kept.
 */
export function trimModelCatalog(
  raw: unknown,
  providerAllowlist?: readonly string[]
): ModelCatalog {
  if (!raw || typeof raw !== "object") return {};
  const allow = providerAllowlist ? new Set(providerAllowlist) : null;
  const result: ModelCatalog = {};

  for (const [providerId, rawProvider] of Object.entries(raw as Record<string, unknown>)) {
    if (allow && !allow.has(providerId)) continue;
    if (!rawProvider || typeof rawProvider !== "object") continue;

    const p = rawProvider as Record<string, unknown>;
    const rawModels = p.models;
    if (!rawModels || typeof rawModels !== "object") continue;

    const models: Record<string, CatalogModelEntry> = {};
    for (const [modelId, rawModel] of Object.entries(rawModels as Record<string, unknown>)) {
      const trimmed = trimModel(rawModel);
      if (trimmed) {
        models[modelId] = trimmed;
      }
    }

    if (Object.keys(models).length === 0) continue;

    const entry: CatalogProviderEntry = { models };
    if (typeof p.api === "string" && p.api.trim()) {
      entry.api = p.api.trim();
    }
    result[providerId] = entry;
  }

  return result;
}
