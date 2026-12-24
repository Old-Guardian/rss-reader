import { estimateTokens, neutralizeTag } from "@/lib/ai/conversation/budget";
import type { StepToolBudget } from "./types";

export const MAX_READ_ARTICLE_TOKENS = 8_000;
export const MIN_READ_ARTICLE_TOKENS = 400;
export const READ_BUDGET_FRACTION = 0.25;
export const MAX_STEP_TOOL_TOKENS = 24_000;
export const SEARCH_PAGE_SIZE = 20;
export const HIGHLIGHTS_PAGE_SIZE = 20;
export const MAX_SCRAPED_CACHE_ENTRIES = 10;

const CJK_CHAR_REGEX = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

export function createStepToolBudget(initialTokens: number): StepToolBudget {
  let remaining = Math.max(0, Math.floor(initialTokens));
  return {
    get remainingTokens() {
      return remaining;
    },
    reset(tokens: number) {
      remaining = Math.max(0, Math.min(MAX_STEP_TOOL_TOKENS, Math.floor(tokens)));
    },
    consume(requestedTokens: number, minTokens = MIN_READ_ARTICLE_TOKENS): number {
      const target = Math.max(0, Math.floor(requestedTokens));
      if (remaining < minTokens || target <= 0) return 0;
      const grant = Math.min(target, remaining);
      remaining = Math.max(0, remaining - grant);
      return grant;
    },
    release(tokens: number) {
      remaining += Math.max(0, Math.floor(tokens));
    },
  };
}

/**
 * Keep as many leading list items as fit the step budget and charge for them.
 * `omitted` tells the model that the list is incomplete.
 */
export function fitItemsToBudget<T>(
  budget: StepToolBudget,
  items: T[]
): { items: T[]; omitted: number } {
  const kept: T[] = [];
  for (const item of items) {
    const cost = estimateTokens(JSON.stringify(item));
    if (cost > budget.remainingTokens) break;
    budget.consume(cost, 0);
    kept.push(item);
  }
  return { items: kept, omitted: items.length - kept.length };
}

export function omittedNote(omitted: number): { omitted?: number; omittedNote?: string } {
  return omitted > 0
    ? {
        omitted,
        omittedNote: `${omitted} items were left out to fit the context budget. Narrow the filters if you need them.`,
      }
    : {};
}

/**
 * Per-read token cap for read_article: ~8k tokens on large-context models,
 * scaled down to 25% of compaction threshold for smaller-context models.
 */
export function computeReadTokenLimit(compactionThreshold: number): number {
  const scaled = Math.floor(compactionThreshold * READ_BUDGET_FRACTION);
  return Math.max(MIN_READ_ARTICLE_TOKENS, Math.min(MAX_READ_ARTICLE_TOKENS, scaled));
}

function escapeAttr(value: string): string {
  return value.replace(/"/g, "'").replace(/[\r\n]+/g, " ");
}

/**
 * Neutralize XML-like wrapper tags inside untrusted library text so content
 * written by strangers cannot break out of tool-result boundaries.
 */
export function sanitizeUntrustedText(text: string): string {
  if (!text) return "";
  return neutralizeTag(
    neutralizeTag(
      neutralizeTag(
        neutralizeTag(
          neutralizeTag(text, "tool_result"),
          "article_content"
        ),
        "context_item"
      ),
      "conversation_summary"
    ),
    "fetched_content"
  );
}

export function wrapUntrustedTag(
  tagName: string,
  attrs: Record<string, string | number | boolean | null | undefined>,
  body: string
): string {
  const attrStr = Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}="${escapeAttr(sanitizeUntrustedText(String(v)))}"`)
    .join(" ");
  const safeBody = sanitizeUntrustedText(body);
  return attrStr
    ? `<${tagName} ${attrStr}>\n${safeBody}\n</${tagName}>`
    : `<${tagName}>\n${safeBody}\n</${tagName}>`;
}

/**
 * Return a short, safe error message suitable for sending back to the model
 * or persisting in the UI — never stack traces or internal details.
 */
export function safeToolError(err: unknown, fallback = "Tool execution failed."): string {
  let msg = "";
  if (typeof err === "string") {
    msg = err;
  } else if (err && typeof err === "object") {
    msg =
      err instanceof Error
        ? err.message
        : typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : "";
  }
  if (msg) {
    const oneLine = msg.replace(/\s+/g, " ").trim();
    // Filter obvious internal errors (Prisma stack/schema dumps, SQL, paths).
    if (/prisma|SELECT |INSERT |UPDATE |DELETE |ECONNREFUSED|\/home\/|node_modules/i.test(oneLine)) {
      return fallback;
    }
    return oneLine.length > 200 ? `${oneLine.slice(0, 197)}…` : oneLine;
  }
  return fallback;
}

export interface TextSliceResult {
  text: string;
  offset: number;
  returnedChars: number;
  totalChars: number;
  estimatedTokens: number;
  hasMore: boolean;
  nextOffset: number | null;
}

/**
 * Slice plain text starting at character `offset` so the chunk roughly fits
 * within `maxTokens`, breaking on paragraph/line/word boundaries when possible.
 */
export function sliceTextByTokensWithOffset(
  fullText: string,
  rawOffset: number,
  maxTokens: number
): TextSliceResult {
  const totalChars = fullText.length;
  const offset = Math.max(0, Math.min(Math.floor(rawOffset || 0), totalChars));
  if (offset >= totalChars || maxTokens <= 0) {
    return {
      text: "",
      offset,
      returnedChars: 0,
      totalChars,
      estimatedTokens: 0,
      hasMore: offset < totalChars,
      nextOffset: offset < totalChars ? offset : null,
    };
  }

  let tokens = 0;
  let end = offset;
  while (end < totalChars) {
    const cost = CJK_CHAR_REGEX.test(fullText[end]) ? 1 : 0.25;
    if (tokens + cost > maxTokens && end > offset) break;
    tokens += cost;
    end++;
  }

  if (end < totalChars) {
    const window = fullText.slice(offset, end);
    const minBreak = Math.floor(window.length * 0.65);
    const paraIdx = window.lastIndexOf("\n\n");
    const lineIdx = window.lastIndexOf("\n");
    const spaceIdx = window.lastIndexOf(" ");
    if (paraIdx >= minBreak) {
      end = offset + paraIdx + 2;
    } else if (lineIdx >= minBreak) {
      end = offset + lineIdx + 1;
    } else if (spaceIdx >= minBreak) {
      end = offset + spaceIdx + 1;
    }
  }

  const slice = fullText.slice(offset, end);
  const hasMore = end < totalChars;
  return {
    text: slice,
    offset,
    returnedChars: slice.length,
    totalChars,
    estimatedTokens: estimateTokens(slice),
    hasMore,
    nextOffset: hasMore ? end : null,
  };
}

export function stripHtmlForSnippet(raw: string | null | undefined, maxChars = 240): string {
  if (!raw) return "";
  const plain = raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= maxChars) return sanitizeUntrustedText(plain);
  return sanitizeUntrustedText(`${plain.slice(0, maxChars - 1).trimEnd()}…`);
}
