/**
 * Approval gating for assistant tool calls: validate ownership/constraints,
 * build server-resolved previews, and execute approved calls from their
 * stored input. Server-only.
 */
import { prisma } from "@/lib/prisma";
import { validateFeedUrl } from "@/lib/utils/url-validator";
import { isKnownUrlForUser } from "@/lib/ai/known-url";
import { getToolDefinition } from "./registry";
import { createStepToolBudget } from "./helpers";
import {
  createToolContext,
  type ToolCallDecision,
} from "./types";
import {
  executeBookmarkArticles,
  executeCreateAlertRule,
  executeMarkArticlesRead,
  executeSubscribeFeed,
  executeTagArticles,
  type BookmarkArticlesInput,
  type CreateAlertRuleInput,
  type MarkArticlesReadInput,
  type SubscribeFeedInput,
  type TagArticlesInput,
} from "./action-tools";
import { executeFetchUrl, type FetchUrlInput } from "./fetch-url";

export const ALLOWABLE_CONVERSATION_TOOLS = new Set([
  "tag_articles",
  "bookmark_articles",
  "mark_articles_read",
]);

async function loadOwnedArticlesForPreview(
  userId: string,
  articleIds: string[]
): Promise<
  | { articles: Array<{ id: string; title: string; source: string | null }> }
  | { error: string }
> {
  const uniqueIds = [...new Set(articleIds)];
  if (uniqueIds.length === 0) {
    return { error: "No article IDs were provided." };
  }
  const rows = await prisma.article.findMany({
    where: { id: { in: uniqueIds }, feed: { userId } },
    select: {
      id: true,
      title: true,
      feed: { select: { title: true } },
    },
  });
  if (rows.length !== uniqueIds.length) {
    return {
      error:
        "One or more article IDs were not found or do not belong to your library.",
    };
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  return {
    articles: uniqueIds.map((id) => {
      const row = byId.get(id)!;
      return {
        id: row.id,
        title: row.title,
        source: row.feed.title || null,
      };
    }),
  };
}

async function buildActionPreview(opts: {
  userId: string;
  conversationId: string;
  toolName: string;
  input: unknown;
}): Promise<
  | { preview: unknown }
  | { error: string }
> {
  const { userId, toolName } = opts;

  switch (toolName) {
    case "tag_articles": {
      const parsed = opts.input as TagArticlesInput;
      const loaded = await loadOwnedArticlesForPreview(userId, parsed.articleIds);
      if ("error" in loaded) return loaded;
      const tagName = parsed.tag.trim();
      const existing =
        parsed.operation === "add"
          ? await prisma.tag.findUnique({
              where: { userId_name: { userId, name: tagName } },
              select: { id: true },
            })
          : null;
      return {
        preview: {
          type: "tag_articles",
          operation: parsed.operation,
          tagName,
          tagIsNew: parsed.operation === "add" && !existing,
          articles: loaded.articles,
        },
      };
    }
    case "bookmark_articles": {
      const parsed = opts.input as BookmarkArticlesInput;
      const loaded = await loadOwnedArticlesForPreview(userId, parsed.articleIds);
      if ("error" in loaded) return loaded;
      return {
        preview: {
          type: "bookmark_articles",
          bookmarked: parsed.bookmarked,
          articles: loaded.articles,
        },
      };
    }
    case "mark_articles_read": {
      const parsed = opts.input as MarkArticlesReadInput;
      const loaded = await loadOwnedArticlesForPreview(userId, parsed.articleIds);
      if ("error" in loaded) return loaded;
      return {
        preview: {
          type: "mark_articles_read",
          read: parsed.read,
          articles: loaded.articles,
        },
      };
    }
    case "subscribe_feed": {
      const parsed = opts.input as SubscribeFeedInput;
      const url = parsed.url.trim();
      const validation = validateFeedUrl(url);
      if (!validation.valid) {
        return { error: validation.error ?? "Invalid feed URL." };
      }
      const existing = await prisma.feed.findUnique({
        where: { url_userId: { url, userId } },
        select: { id: true },
      });
      if (existing) {
        return { error: "This feed is already added." };
      }
      const uniqueCategoryIds = [...new Set(parsed.categoryIds ?? [])];
      let categories: Array<{ id: string; name: string }> = [];
      if (uniqueCategoryIds.length > 0) {
        const rows = await prisma.category.findMany({
          where: { id: { in: uniqueCategoryIds }, userId },
          select: { id: true, name: true },
        });
        if (rows.length !== uniqueCategoryIds.length) {
          return {
            error: "One or more category IDs were not found in your library.",
          };
        }
        const byId = new Map(rows.map((r) => [r.id, r]));
        categories = uniqueCategoryIds.map((id) => byId.get(id)!);
      }
      return {
        preview: {
          type: "subscribe_feed",
          url,
          categories,
        },
      };
    }
    case "create_alert_rule": {
      const parsed = opts.input as CreateAlertRuleInput;
      const count = await prisma.notificationRule.count({ where: { userId } });
      if (count >= 50) {
        return { error: "Maximum 50 alert rules allowed." };
      }
      return {
        preview: {
          type: "create_alert_rule",
          name: parsed.name,
          keywords: parsed.keywords,
        },
      };
    }
    default:
      return { error: "Unknown tool." };
  }
}

/**
 * Decide whether a tool call may run automatically, must wait for user
 * approval, or is invalid (returned to the model as an error, no card).
 * Records the call ID as seen so duplicates within the same message fail.
 */
export async function decideToolCall(opts: {
  userId: string;
  conversationId: string;
  toolName: string;
  toolCallId: string;
  input: unknown;
  seenToolCallIds: Set<string>;
  allowedToolNames: ReadonlySet<string>;
}): Promise<ToolCallDecision> {
  if (
    !opts.toolCallId ||
    opts.seenToolCallIds.has(opts.toolCallId)
  ) {
    return {
      kind: "invalid",
      error:
        "Duplicate or missing tool call ID. Use a new tool call instead of reusing one.",
    };
  }
  opts.seenToolCallIds.add(opts.toolCallId);

  if (!opts.allowedToolNames.has(opts.toolName)) {
    return {
      kind: "invalid",
      error: `Tool "${opts.toolName}" is not enabled for this agent.`,
    };
  }

  const def = getToolDefinition(opts.toolName);
  if (!def) {
    return { kind: "invalid", error: `Unknown tool "${opts.toolName}".` };
  }

  // All library read tools run freely; fetch_url has its own known-URL rule.
  if (def.kind === "read" && def.name !== "fetch_url") {
    return { kind: "auto" };
  }

  if (!def.inputSchema) {
    return { kind: "invalid", error: "Tool input could not be validated." };
  }
  const parsed = def.inputSchema.safeParse(opts.input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      kind: "invalid",
      error: `Invalid tool input: ${issue?.message ?? "invalid arguments"}`,
    };
  }
  const input = parsed.data;

  if (def.name === "fetch_url") {
    const fetchInput = input as FetchUrlInput;
    const url = fetchInput.url.trim();
    const validation = validateFeedUrl(url);
    if (!validation.valid) {
      return { kind: "invalid", error: validation.error ?? "Invalid URL." };
    }
    const known = await isKnownUrlForUser({
      userId: opts.userId,
      conversationId: opts.conversationId,
      rawUrl: url,
    });
    if (known) {
      return { kind: "auto" };
    }
    return {
      kind: "pending",
      input,
      preview: {
        type: "fetch_url",
        url,
      },
    };
  }

  if (def.kind !== "action") {
    return { kind: "invalid", error: "Unsupported tool kind." };
  }

  const previewResult = await buildActionPreview({
    userId: opts.userId,
    conversationId: opts.conversationId,
    toolName: def.name,
    input,
  });
  if ("error" in previewResult) {
    return { kind: "invalid", error: previewResult.error };
  }

  if (ALLOWABLE_CONVERSATION_TOOLS.has(def.name)) {
    // Re-read conversation allowances from the DB at decision time.
    const conv = await prisma.conversation.findFirst({
      where: { id: opts.conversationId, userId: opts.userId },
      select: { allowedTools: true },
    });
    if (conv?.allowedTools?.includes(def.name)) {
      return {
        kind: "auto",
        preview: previewResult.preview,
      };
    }
  }

  return {
    kind: "pending",
    input,
    preview: previewResult.preview,
  };
}

export interface ApprovedToolExecutionResult {
  output: unknown;
  errorText: string | null;
}

/**
 * Execute an approved tool call directly from its stored input (answer route).
 * Re-validates the schema and ownership inside the shared write functions.
 */
export async function executeApprovedToolCall(opts: {
  userId: string;
  conversationId: string;
  messageId: string;
  toolName: string;
  input: unknown;
  compactionThreshold: number;
  /** Tokens the result may still use before the reply hits its budget. */
  remainingTokens: number;
}): Promise<ApprovedToolExecutionResult> {
  const def = getToolDefinition(opts.toolName);
  const fail = (text: string): ApprovedToolExecutionResult => ({
    output: { error: text },
    errorText: text,
  });

  if (!def) return fail("Unknown tool.");
  if (def.kind !== "action" && def.name !== "fetch_url") {
    return fail("This tool does not require approval.");
  }
  if (!def.inputSchema) return fail("Tool input could not be validated.");
  const parsed = def.inputSchema.safeParse(opts.input);
  if (!parsed.success) {
    return fail(
      `Invalid stored tool input: ${parsed.error.issues[0]?.message ?? "invalid"}`
    );
  }
  const input = parsed.data;

  const stepBudget = createStepToolBudget(0);
  stepBudget.reset(opts.remainingTokens);
  const ctx = createToolContext({
    userId: opts.userId,
    conversationId: opts.conversationId,
    assistantMessageId: opts.messageId,
    compactionThreshold: opts.compactionThreshold,
    stepBudget,
    allowedToolNames: new Set([def.name]),
  });

  let output: unknown;
  try {
    switch (def.name) {
      case "tag_articles":
        output = await executeTagArticles(ctx, input as TagArticlesInput);
        break;
      case "bookmark_articles":
        output = await executeBookmarkArticles(ctx, input as BookmarkArticlesInput);
        break;
      case "mark_articles_read":
        output = await executeMarkArticlesRead(ctx, input as MarkArticlesReadInput);
        break;
      case "subscribe_feed":
        output = await executeSubscribeFeed(ctx, input as SubscribeFeedInput);
        break;
      case "create_alert_rule":
        output = await executeCreateAlertRule(ctx, input as CreateAlertRuleInput);
        break;
      case "fetch_url":
        output = await executeFetchUrl(ctx, input as FetchUrlInput);
        break;
      default:
        return fail("Unknown tool.");
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Tool execution failed.";
    return { output: { error: message }, errorText: message };
  }

  const errorText =
    output &&
    typeof output === "object" &&
    !Array.isArray(output) &&
    typeof (output as { error?: unknown }).error === "string"
      ? (output as { error: string }).error
      : null;
  return { output, errorText };
}
