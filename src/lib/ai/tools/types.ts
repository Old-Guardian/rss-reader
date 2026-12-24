import type { Tool } from "ai";
import type { z } from "zod";
import type { ToolKind, ToolName } from "./catalog";

export type { ToolKind, ToolName };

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

export type ToolCallDecision =
  | { kind: "auto"; preview?: unknown }
  | { kind: "pending"; preview: unknown; input: unknown }
  | { kind: "invalid"; error: string };

export interface FetchedUrlPage {
  requestedUrl: string;
  finalUrl: string;
  title: string | null;
  contentType: string;
  text: string;
  feedUrls: string[];
}

export interface ToolContext {
  userId: string;
  conversationId: string;
  assistantMessageId: string;
  compactionThreshold: number;
  stepBudget: StepToolBudget;
  /**
   * Per-reply cache of on-demand scraped full text (keyed by articleId).
   * Keeps offset continuations consistent within one reply without writing
   * scraped text back to the article library.
   */
  scrapedCache: Map<string, string>;
  /** Per-reply cache of fetched URLs (keyed by normalized URL). */
  fetchedUrlCache: Map<string, FetchedUrlPage>;
  /**
   * Request-scoped approval decisions keyed by toolCallId. Populated by the
   * stream's toolApproval callback; execution fails closed without it.
   */
  callDecisions: Map<string, ToolCallDecision>;
  /** In-flight automatically executed action promises for crash reconciliation. */
  autoActionPromises: Map<string, Promise<unknown>>;
  /** Tools the current agent permits; checked fail-closed by the execution gate. */
  allowedToolNames: ReadonlySet<string>;
  nextApprovalOrder: number;
}

export interface ToolDefinition {
  name: ToolName;
  kind: ToolKind;
  description: string;
  /** Present on tools that can require approval so DB rows can revalidate input. */
  inputSchema?: z.ZodType;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  create(ctx: ToolContext): Tool<any, any>;
}

export function createToolContext(opts: {
  userId: string;
  conversationId: string;
  assistantMessageId: string;
  compactionThreshold: number;
  stepBudget: StepToolBudget;
  allowedToolNames: ReadonlySet<string>;
  /** Calls this reply already has, so rows keep the order of the calls. */
  priorCallCount?: number;
}): ToolContext {
  return {
    userId: opts.userId,
    conversationId: opts.conversationId,
    assistantMessageId: opts.assistantMessageId,
    compactionThreshold: opts.compactionThreshold,
    stepBudget: opts.stepBudget,
    scrapedCache: new Map<string, string>(),
    fetchedUrlCache: new Map<string, FetchedUrlPage>(),
    callDecisions: new Map<string, ToolCallDecision>(),
    autoActionPromises: new Map<string, Promise<unknown>>(),
    allowedToolNames: opts.allowedToolNames,
    nextApprovalOrder: opts.priorCallCount ?? 0,
  };
}
