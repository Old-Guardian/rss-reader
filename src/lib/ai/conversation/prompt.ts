import type { ModelMessage, ToolCallPart, ToolResultPart } from "ai";
import type { ProviderKind } from "@/lib/ai/catalog";
import type { EffortLevel } from "@/lib/ai/effort";
import {
  MESSAGE_OVERHEAD_TOKENS,
  buildConversationInstructions,
  computeContextBudget,
  computeItemTruncation,
  estimateMessageTokens,
  estimateTokens,
  extractHistoryTextFromParts,
  extractTextFromParts,
  formatSummaryBlock,
  isStoredToolCallPart,
  isStoredToolResultPart,
  reserveOutputTokens,
  truncateToTokens,
  type StoredToolCallPart,
  type StoredToolResultPart,
} from "./budget";

export {
  buildConversationInstructions,
  estimateTokens,
  extractTextFromParts,
  reserveOutputTokens,
};

export interface ContextItemInput {
  id: string;
  title: string;
  url: string | null;
  sourceName: string | null;
  content: string;
}

export interface HistoryMessageInput {
  role: "user" | "assistant";
  parts: unknown;
  modelId?: string | null;
}

function escapeAttr(value: string): string {
  return value.replace(/"/g, "'").replace(/[\r\n]+/g, " ");
}

function toToolResultOutput(result: StoredToolResultPart | undefined): ToolResultPart["output"] {
  if (!result) {
    return {
      type: "error-text",
      value: "Tool call was interrupted before a result was returned.",
    };
  }
  if (result.isError) {
    return {
      type: "error-text",
      value: result.errorText || "Tool execution failed.",
    };
  }
  if (typeof result.output === "string") {
    return { type: "text", value: result.output };
  }
  return {
    type: "json",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    value: (result.output === undefined ? null : result.output) as any,
  };
}

/**
 * Convert a single stored assistant message's parts into valid ModelMessage[]
 * entries (assistant + tool messages), keeping every tool call paired with its
 * result and omitting reasoning / cross-provider metadata from earlier turns.
 *
 * When `supportsTools` is false, flattens tool calls and shortened results into
 * plain assistant text so non-tool models never receive tool-call parts.
 */
function convertAssistantHistoryMessage(
  parts: unknown,
  supportsTools: boolean,
  flattenHistory = false
): ModelMessage[] {
  if (!Array.isArray(parts)) return [];

  if (!supportsTools || flattenHistory) {
    const flattened = extractHistoryTextFromParts(parts, 1200);
    return flattened ? [{ role: "assistant", content: flattened }] : [];
  }

  const resultsByCallId = new Map<string, StoredToolResultPart>();
  for (const part of parts) {
    if (isStoredToolResultPart(part) && !resultsByCallId.has(part.toolCallId)) {
      resultsByCallId.set(part.toolCallId, part);
    }
  }

  const emitted: ModelMessage[] = [];
  const emittedResultIds = new Set<string>();
  let assistantBuffer: Array<{ type: "text"; text: string } | ToolCallPart> = [];
  let pendingToolCalls: StoredToolCallPart[] = [];

  const flushAssistantAndTools = () => {
    if (assistantBuffer.length > 0) {
      emitted.push({
        role: "assistant",
        content: assistantBuffer,
      });
      assistantBuffer = [];
    }
    if (pendingToolCalls.length > 0) {
      const toolParts: ToolResultPart[] = [];
      for (const tc of pendingToolCalls) {
        if (emittedResultIds.has(tc.toolCallId)) continue;
        emittedResultIds.add(tc.toolCallId);
        toolParts.push({
          type: "tool-result",
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          output: toToolResultOutput(resultsByCallId.get(tc.toolCallId)),
        });
      }
      if (toolParts.length > 0) {
        emitted.push({ role: "tool", content: toolParts });
      }
      pendingToolCalls = [];
    }
  };

  for (const raw of parts) {
    if (!raw || typeof raw !== "object") continue;
    const p = raw as Record<string, unknown>;

    if (p.type === "text" && typeof p.text === "string") {
      if (p.text.length === 0) continue;
      // Starting new text after tool calls closes the previous call/result pair.
      if (pendingToolCalls.length > 0) {
        flushAssistantAndTools();
      }
      assistantBuffer.push({ type: "text", text: p.text });
    } else if (isStoredToolCallPart(raw)) {
      assistantBuffer.push({
        type: "tool-call",
        toolCallId: raw.toolCallId,
        toolName: raw.toolName,
        // A malformed call is stored with its raw text; providers need an object.
        input: raw.input && typeof raw.input === "object" ? raw.input : {},
      });
      pendingToolCalls.push(raw);
    } else if (isStoredToolResultPart(raw)) {
      // Flush all contiguous tool calls together with their matched results
      // (handles parallel tool calls whose results finished out of order).
      if (pendingToolCalls.length > 0) {
        flushAssistantAndTools();
      }
      // Orphan tool-result without a preceding tool-call is skipped.
    }
    // Reasoning parts (and any unknown/invalid stored parts) are intentionally
    // omitted when replaying earlier completed turns across models/providers.
  }

  flushAssistantAndTools();
  return emitted;
}

function toolResultOutput(
  result: StoredToolResultPart
): ToolResultPart["output"] {
  if (result.isError) {
    return {
      type: "error-text",
      value: result.errorText || "Tool execution failed.",
    };
  }
  if (typeof result.output === "string") {
    return { type: "text", value: result.output };
  }
  return {
    type: "json",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    value: (result.output === undefined ? null : result.output) as any,
  };
}

/**
 * Rebuild a reply that is being continued after tool approval step by step
 * from its stored parts, preserving reasoning text, per-part provider metadata
 * as `providerOptions` (Anthropic thinking signatures, OpenAI Responses item
 * metadata, DeepSeek reasoning tool continuations) and paired tool results.
 *
 * This is intentionally different from earlier-turn conversion, which drops
 * reasoning/metadata because the same request/model is not being continued.
 */
export function buildContinuationAssistantMessages(
  parts: unknown
): ModelMessage[] {
  if (!Array.isArray(parts)) return [];

  // Assign effective step indexes. New rows store stepIndex on every part;
  // older rows have it only on tool-call/tool-result, so text/reasoning after
  // a tool result starts the next step.
  let currentStep = 0;
  let prevWasToolResult = false;
  const effectiveSteps: number[] = [];
  for (const raw of parts) {
    const p =
      raw && typeof raw === "object"
        ? (raw as Record<string, unknown>)
        : {};
    if (typeof p.stepIndex === "number" && Number.isFinite(p.stepIndex)) {
      currentStep = p.stepIndex;
    } else if (
      (p.type === "text" || p.type === "reasoning") &&
      prevWasToolResult
    ) {
      currentStep += 1;
    }
    effectiveSteps.push(currentStep);
    prevWasToolResult = p.type === "tool-result";
  }

  interface StepBucket {
    assistant: Array<Record<string, unknown>>;
    toolCallOrder: Map<string, number>;
    results: Array<{ part: StoredToolResultPart; index: number }>;
  }
  const buckets = new Map<number, StepBucket>();
  const getBucket = (step: number): StepBucket => {
    let bucket = buckets.get(step);
    if (!bucket) {
      bucket = { assistant: [], toolCallOrder: new Map(), results: [] };
      buckets.set(step, bucket);
    }
    return bucket;
  };

  // First assign assistant parts so tool-call order is known before results.
  parts.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const p = raw as Record<string, unknown>;
    const step = effectiveSteps[idx];
    const bucket = getBucket(step);
    if (isStoredToolCallPart(raw)) {
      const meta = raw.providerMetadata;
      if (!bucket.toolCallOrder.has(raw.toolCallId)) {
        bucket.toolCallOrder.set(raw.toolCallId, bucket.toolCallOrder.size);
      }
      bucket.assistant.push({
        type: "tool-call",
        toolCallId: raw.toolCallId,
        toolName: raw.toolName,
        input:
          raw.input && typeof raw.input === "object"
            ? raw.input
            : {},
        ...(meta && Object.keys(meta).length > 0
          ? { providerOptions: meta }
          : {}),
      });
    } else if (p.type === "reasoning" && typeof p.text === "string") {
      const meta = p.providerMetadata;
      if (p.text.length === 0 && !meta) return;
      bucket.assistant.push({
        type: "reasoning",
        text: p.text,
        ...(meta && Object.keys(meta).length > 0
          ? { providerOptions: meta }
          : {}),
      });
    } else if (p.type === "text" && typeof p.text === "string") {
      const meta = p.providerMetadata;
      if (p.text.length === 0 && !meta) return;
      bucket.assistant.push({
        type: "text",
        text: p.text,
        ...(meta && Object.keys(meta).length > 0
          ? { providerOptions: meta }
          : {}),
      });
    } else if (isStoredToolResultPart(raw)) {
      bucket.results.push({ part: raw, index: idx });
    }
  });

  const messages: ModelMessage[] = [];
  const orderedSteps = [...buckets.keys()].sort((a, b) => a - b);
  for (const step of orderedSteps) {
    const bucket = buckets.get(step)!;
    if (bucket.assistant.length > 0) {
      messages.push({
        role: "assistant",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        content: bucket.assistant as any,
      });
    }
    if (bucket.results.length > 0) {
      const sorted = [...bucket.results].sort((a, b) => {
        const ao = bucket.toolCallOrder.get(a.part.toolCallId);
        const bo = bucket.toolCallOrder.get(b.part.toolCallId);
        if (ao == null && bo == null) return a.index - b.index;
        if (ao == null) return 1;
        if (bo == null) return -1;
        return ao - bo || a.index - b.index;
      });
      const content: ToolResultPart[] = sorted.map(({ part }) => ({
        type: "tool-result",
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        output: toolResultOutput(part),
        ...(part.providerMetadata &&
        Object.keys(part.providerMetadata).length > 0
          ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
            { providerOptions: part.providerMetadata as any }
          : {}),
      }));
      messages.push({ role: "tool", content });
    }
  }
  return messages;
}

/**
 * Estimate token usage for an assembled ModelMessage[] array plus instructions.
 * Used by `prepareStep` to check the remaining context budget before each tool step.
 */
export function estimateModelMessagesTokens(
  instructions: string,
  messages: readonly ModelMessage[]
): number {
  let total = estimateTokens(instructions);
  for (const msg of messages) {
    total += MESSAGE_OVERHEAD_TOKENS;
    if (typeof msg.content === "string") {
      total += estimateTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string") {
          total += estimateTokens(p.text);
        } else if (p.type === "reasoning" && typeof p.text === "string") {
          total += estimateTokens(p.text);
        } else if (p.type === "tool-call") {
          try {
            total += estimateTokens(String(p.toolName ?? "")) + estimateTokens(JSON.stringify(p.input ?? {})) + 6;
          } catch {
            total += 20;
          }
        } else if (p.type === "tool-result") {
          try {
            total += estimateTokens(String(p.toolName ?? "")) + estimateTokens(JSON.stringify(p.output ?? {})) + 6;
          } catch {
            total += 20;
          }
        }
      }
    }
  }
  return total;
}

/**
 * Assemble the prompt message list within the model's compaction threshold
 * (instructions included), so turns are omitted only as a fallback when
 * compaction fails or nothing older can be compacted.
 *
 * Prompt order: context items, summary, kept turns, new message.
 */
export function buildConversationMessages(opts: {
  contextItems: ContextItemInput[];
  summary?: string | null;
  history: HistoryMessageInput[];
  contextLength: number | null;
  maxOutput: number | null;
  providerKind: ProviderKind;
  effort: EffortLevel | null;
  instructions: string;
  supportsTools?: boolean;
  /**
   * The request is known to fit (provider usage can say so when the rough
   * estimate here, high for CJK, would not): never omit turns.
   */
  fits?: boolean;
}): {
  messages: ModelMessage[];
  omittedTurns: number;
  truncatedItemIds: string[];
  maxOutputTokens: number;
  compactionThreshold: number;
} {
  const supportsTools = opts.supportsTools ?? false;
  const budget = computeContextBudget({
    contextLength: opts.contextLength,
    maxOutput: opts.maxOutput,
    providerKind: opts.providerKind,
    effort: opts.effort,
  });
  const instructionTokens = estimateTokens(opts.instructions);
  const messageBudget = Math.max(
    0,
    budget.compactionThreshold - instructionTokens
  );

  const messages: ModelMessage[] = [];
  const truncatedItemIds: string[] = [];
  let contextTokens = 0;

  if (opts.contextItems.length > 0) {
    const contextBudget = Math.floor(messageBudget * 0.5);
    const itemsWithTokens = opts.contextItems.map((item) => ({
      item,
      estimatedTokens: estimateTokens(item.content),
    }));
    const truncation = computeItemTruncation(
      itemsWithTokens.map(({ item, estimatedTokens }) => ({
        id: item.id,
        estimatedTokens,
      })),
      contextBudget
    );

    const blocks = itemsWithTokens.map(({ item }, idx) => {
      const attrs = [
        `index="${idx + 1}"`,
        `title="${escapeAttr(item.title)}"`,
        item.sourceName ? `source="${escapeAttr(item.sourceName)}"` : null,
        item.url ? `url="${escapeAttr(item.url)}"` : null,
      ]
        .filter(Boolean)
        .join(" ");

      let body = item.content;
      const keptLimit = truncation.keptTokensById.get(item.id);
      if (truncation.truncatedItemIds.includes(item.id) && keptLimit != null) {
        const res = truncateToTokens(item.content, keptLimit);
        if (res.truncated) {
          truncatedItemIds.push(item.id);
          body = `${res.text}\n[truncated]`;
        } else {
          body = res.text;
        }
      }

      return `<context_item ${attrs}>\n${body}\n</context_item>`;
    });

    const contextText = `Attached context items:\n\n${blocks.join("\n\n")}`;
    contextTokens = estimateTokens(contextText) + MESSAGE_OVERHEAD_TOKENS;
    messages.push({ role: "user", content: contextText });
  }

  let summaryTokens = 0;
  if (opts.summary && opts.summary.trim().length > 0) {
    const summaryText = formatSummaryBlock(opts.summary);
    summaryTokens = estimateTokens(summaryText) + MESSAGE_OVERHEAD_TOKENS;
    messages.push({ role: "user", content: summaryText });
  }

  interface ConvertedEntry {
    role: "user" | "assistant";
    modelMessages: ModelMessage[];
    tokens: number;
  }

  const convertedHistory: ConvertedEntry[] = [];
  for (const m of opts.history) {
    if (m.role === "user") {
      const text = extractTextFromParts(m.parts);
      if (!text) continue;
      convertedHistory.push({
        role: "user",
        modelMessages: [{ role: "user", content: text }],
        tokens: estimateTokens(text) + MESSAGE_OVERHEAD_TOKENS,
      });
    } else {
      // ChatGPT plan tool continuations need their encrypted reasoning item;
      // earlier turns do not carry it, so plan history is flattened rather
      // than replaying function_call/result items without reasoning.
      const flattenHistory = opts.providerKind === "chatgpt-plan";
      const modelMessages = convertAssistantHistoryMessage(
        m.parts,
        supportsTools,
        flattenHistory
      );
      if (modelMessages.length === 0) continue;
      const tokens =
        (supportsTools && !flattenHistory
          ? estimateMessageTokens(m.parts)
          : estimateTokens(extractHistoryTextFromParts(m.parts, 1200))) +
        MESSAGE_OVERHEAD_TOKENS * modelMessages.length;
      convertedHistory.push({
        role: "assistant",
        modelMessages,
        tokens,
      });
    }
  }

  if (convertedHistory.length === 0) {
    return {
      messages,
      omittedTurns: 0,
      truncatedItemIds,
      maxOutputTokens: budget.outputReserve,
      compactionThreshold: budget.compactionThreshold,
    };
  }

  const remainingBudget = Math.max(
    0,
    messageBudget - contextTokens - summaryTokens
  );

  // Group history into whole turns starting at each user message so tool calls
  // and their results are never separated when older turns are omitted.
  const turns: Array<ConvertedEntry[]> = [];
  for (const entry of convertedHistory) {
    if (entry.role === "user" || turns.length === 0) {
      turns.push([entry]);
    } else {
      turns[turns.length - 1].push(entry);
    }
  }

  const keptTurns: Array<ConvertedEntry[]> = [];
  let usedTokens = 0;

  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const turnTokens = turn.reduce((sum, e) => sum + e.tokens, 0);
    const isLatest = i === turns.length - 1;

    if (opts.fits || isLatest || usedTokens + turnTokens <= remainingBudget) {
      keptTurns.unshift(turn);
      usedTokens += turnTokens;
    } else {
      break;
    }
  }

  const omittedTurns = turns.length - keptTurns.length;
  for (const turn of keptTurns) {
    for (const entry of turn) {
      messages.push(...entry.modelMessages);
    }
  }

  return {
    messages,
    omittedTurns,
    truncatedItemIds,
    maxOutputTokens: budget.outputReserve,
    compactionThreshold: budget.compactionThreshold,
  };
}
