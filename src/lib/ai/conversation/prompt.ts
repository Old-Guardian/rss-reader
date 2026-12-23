import type { ModelMessage } from "ai";
import type { ProviderKind } from "@/lib/ai/catalog";
import type { EffortLevel } from "@/lib/ai/effort";
import {
  MESSAGE_OVERHEAD_TOKENS,
  buildConversationInstructions,
  computeContextBudget,
  computeItemTruncation,
  estimateTokens,
  extractTextFromParts,
  formatSummaryBlock,
  reserveOutputTokens,
  truncateToTokens,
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
}

function escapeAttr(value: string): string {
  return value.replace(/"/g, "'").replace(/[\r\n]+/g, " ");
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
} {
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

  // Extract text-only history messages (never send reasoning parts back)
  const textHistory = opts.history
    .map((m) => ({
      role: m.role,
      text: extractTextFromParts(m.parts),
    }))
    .filter((m) => m.text.length > 0);

  if (textHistory.length === 0) {
    return {
      messages,
      omittedTurns: 0,
      truncatedItemIds,
      maxOutputTokens: budget.outputReserve,
    };
  }

  const remainingBudget = Math.max(
    0,
    messageBudget - contextTokens - summaryTokens
  );

  // Group history into turns starting at each user message so we drop whole turns cleanly.
  const turns: Array<typeof textHistory> = [];
  for (const msg of textHistory) {
    if (msg.role === "user" || turns.length === 0) {
      turns.push([msg]);
    } else {
      turns[turns.length - 1].push(msg);
    }
  }

  const keptTurns: Array<typeof textHistory> = [];
  let usedTokens = 0;

  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const turnTokens = turn.reduce(
      (sum, m) => sum + estimateTokens(m.text) + MESSAGE_OVERHEAD_TOKENS,
      0
    );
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
    for (const msg of turn) {
      messages.push({ role: msg.role, content: msg.text });
    }
  }

  return {
    messages,
    omittedTurns,
    truncatedItemIds,
    maxOutputTokens: budget.outputReserve,
  };
}
