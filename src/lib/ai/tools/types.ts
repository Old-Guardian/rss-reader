import type { Tool } from "ai";

export type ToolKind = "read" | "action";

/**
 * Shared token budget across parallel tool calls within one step so multiple
 * large reads in the same step cannot overflow the model's context window.
 */
export interface StepToolBudget {
  remainingTokens: number;
  reset(tokens: number): void;
  consume(requestedTokens: number, minTokens?: number): number;
  /** Give back the unused part of a grant. */
  release(tokens: number): void;
}

export interface ToolContext {
  userId: string;
  compactionThreshold: number;
  stepBudget: StepToolBudget;
  /**
   * Per-reply cache of on-demand scraped full text (keyed by articleId).
   * Keeps offset continuations consistent within one reply without writing
   * scraped text back to the article library.
   */
  scrapedCache: Map<string, string>;
}

export interface ToolDefinition {
  name: string;
  kind: ToolKind;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  create(ctx: ToolContext): Tool<any, any>;
}
