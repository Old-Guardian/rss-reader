import type { ProviderKind, ReasoningStyle } from "./catalog";

export type EffortLevel = "off" | "low" | "medium" | "high";

export const ALL_EFFORTS: readonly EffortLevel[] = ["off", "low", "medium", "high"];

export function effortLabel(
  effort: EffortLevel,
  reasoningStyle: ReasoningStyle | string | null
): string {
  if (reasoningStyle === "toggle") {
    return effort === "off" ? "Off" : "On";
  }
  switch (effort) {
    case "off":
      return "Off";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
  }
}

export interface EffortModelInfo {
  reasoningStyle: ReasoningStyle | string | null;
  effortValues: string[];
  maxOutput: number | null;
  defaultEffort?: string | null;
}

/**
 * Returns the unified effort levels supported by this model (in UI order).
 * Returns [] when the model does not support reasoning.
 */
export function availableEfforts(model: EffortModelInfo): EffortLevel[] {
  const style = model.reasoningStyle;
  if (!style) return [];

  if (style === "toggle") {
    return ["off", "high"];
  }

  if (style === "budget") {
    return ["off", "low", "medium", "high"];
  }

  if (style === "effort") {
    const allowed = new Set(model.effortValues);
    const result: EffortLevel[] = [];
    if (allowed.has("none")) result.push("off");
    if (allowed.has("low")) result.push("low");
    if (allowed.has("medium")) result.push("medium");
    if (allowed.has("high")) result.push("high");
    return result;
  }

  return [];
}

/**
 * Resolve an effective effort level against what the model supports.
 * Returns null if the model does not support reasoning.
 */
export function resolveEffort(
  model: EffortModelInfo,
  requested?: string | null
): EffortLevel | null {
  const options = availableEfforts(model);
  if (options.length === 0) return null;

  if (requested && (options as string[]).includes(requested)) {
    return requested as EffortLevel;
  }

  if (model.defaultEffort && (options as string[]).includes(model.defaultEffort)) {
    return model.defaultEffort as EffortLevel;
  }

  if (options.includes("medium")) return "medium";
  if (options.includes("low")) return "low";
  return options[0];
}

const ANTHROPIC_BUDGET_TOKENS: Record<Exclude<EffortLevel, "off">, number> = {
  low: 2048,
  medium: 8192,
  high: 24576,
};

function capBudgetTokens(desired: number, maxOutput: number | null): number {
  if (!maxOutput || maxOutput <= 0) return desired;
  const half = Math.floor(maxOutput / 2);
  if (half < 1024) return Math.max(1024, Math.min(desired, maxOutput - 1));
  return Math.min(desired, half);
}

/**
 * Build AI SDK `providerOptions` for the given provider kind, model capabilities,
 * and unified effort level.
 */
export function effortToProviderOptions(
  kind: ProviderKind,
  model: EffortModelInfo,
  effort: EffortLevel | null
): Record<string, Record<string, unknown>> | undefined {
  if (kind === "chatgpt-plan") {
    const openai: Record<string, unknown> = {
      store: false,
      forceReasoning: true,
      systemMessageMode: "developer",
    };
    if (model.reasoningStyle && effort) {
      openai.reasoningEffort = effort === "off" ? "none" : effort;
      openai.reasoningSummary = "auto";
    }
    return { openai };
  }

  if (!model.reasoningStyle || !effort) return undefined;

  if (kind === "openai") {
    return {
      openai: {
        reasoningEffort: effort === "off" ? "none" : effort,
      },
    };
  }

  if (kind === "anthropic") {
    if (effort === "off") return undefined;

    if (model.reasoningStyle === "effort") {
      return {
        anthropic: {
          thinking: { type: "adaptive" },
          effort,
        },
      };
    }

    // "budget" and "toggle" use explicit thinking token budgets on Anthropic
    const desired = ANTHROPIC_BUDGET_TOKENS[effort];
    const budgetTokens = capBudgetTokens(desired, model.maxOutput);
    return {
      anthropic: {
        thinking: { type: "enabled", budgetTokens },
      },
    };
  }

  // openai-compatible (createOpenAICompatible({ name: "compat" }))
  return {
    compat: {
      reasoningEffort: effort === "off" ? "none" : effort,
    },
  };
}

const REASONING_ALLOWANCE: Record<EffortLevel, number> = {
  off: 0,
  low: 4096,
  medium: 8192,
  high: 16384,
};

/**
 * Extra output token budget added to task limits when reasoning is enabled so
 * small task limits (e.g. 300 / 700 tokens) aren't exhausted by thinking tokens.
 * Anthropic counts the thinking budget inside max_tokens and requires
 * max_tokens > budget_tokens, so its allowance never falls below that budget
 * (High: 24576).
 */
export function reasoningAllowance(
  kind: ProviderKind,
  effort: EffortLevel | null | undefined
): number {
  if (!effort || effort === "off") return 0;
  const allowance = REASONING_ALLOWANCE[effort];
  return kind === "anthropic"
    ? Math.max(allowance, ANTHROPIC_BUDGET_TOKENS[effort])
    : allowance;
}

/**
 * Task output limit plus the reasoning allowance, capped at the model's max
 * output when known: providers reject requests whose max tokens exceed it.
 */
export function outputTokenLimit(
  kind: ProviderKind,
  base: number,
  effort: EffortLevel | null | undefined,
  maxOutput: number | null | undefined
): number {
  const desired = base + reasoningAllowance(kind, effort);
  return maxOutput && maxOutput > 0 ? Math.min(desired, maxOutput) : desired;
}
