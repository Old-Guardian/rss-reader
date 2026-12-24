import { tool } from "ai";
import { z } from "zod";
import { estimateTokens } from "@/lib/ai/conversation/budget";
import {
  createNotificationRule,
  setArticleBookmarks,
  setArticleReadState,
  setTagOnArticles,
  subscribeFeed,
} from "@/lib/library-actions";
import {
  safeToolError,
  sanitizeUntrustedText,
} from "./helpers";
import type { ToolContext, ToolDefinition } from "./types";

export const MAX_ACTION_ARTICLES = 50;

export const tagArticlesSchema = z.object({
  articleIds: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(MAX_ACTION_ARTICLES)
    .describe("Explicit article IDs (1–50) to change."),
  tag: z.string().trim().min(1).max(50).describe("Tag name."),
  operation: z
    .enum(["add", "remove"])
    .describe('"add" applies the tag (creating it if needed); "remove" only removes it.'),
});

export const bookmarkArticlesSchema = z.object({
  articleIds: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(MAX_ACTION_ARTICLES)
    .describe("Explicit article IDs (1–50) to update."),
  bookmarked: z.boolean().describe("True to bookmark, false to remove bookmarks."),
});

export const markArticlesReadSchema = z.object({
  articleIds: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(MAX_ACTION_ARTICLES)
    .describe("Explicit article IDs (1–50) to update."),
  read: z.boolean().describe("True to mark read, false to mark unread."),
});

export const subscribeFeedSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .describe("Feed URL (RSS/Atom/JSON feed address only, no autodiscovery)."),
  categoryIds: z
    .array(z.string().trim().min(1).max(128))
    .max(50)
    .optional()
    .describe("Existing category IDs to file the feed under. Categories cannot be created."),
});

export const createAlertRuleSchema = z.object({
  name: z.string().trim().min(1).max(100).describe("Alert rule name."),
  keywords: z
    .array(z.string().trim().min(1).max(100))
    .min(1)
    .max(20)
    .describe("Keywords; new matching articles trigger the alert."),
});

export type TagArticlesInput = z.infer<typeof tagArticlesSchema>;
export type BookmarkArticlesInput = z.infer<typeof bookmarkArticlesSchema>;
export type MarkArticlesReadInput = z.infer<typeof markArticlesReadSchema>;
export type SubscribeFeedInput = z.infer<typeof subscribeFeedSchema>;
export type CreateAlertRuleInput = z.infer<typeof createAlertRuleSchema>;

function chargeActionResult(ctx: ToolContext, result: unknown): void {
  const text = JSON.stringify(result ?? null);
  const cost = estimateTokens(text) + 4;
  ctx.stepBudget.consume(cost, 0);
}

export async function executeTagArticles(
  ctx: ToolContext,
  input: TagArticlesInput
): Promise<unknown> {
  try {
    const result = await setTagOnArticles({
      userId: ctx.userId,
      articleIds: input.articleIds,
      tagName: input.tag,
      operation: input.operation,
    });
    const output = {
      ok: true,
      action: "tag_articles",
      operation: input.operation,
      tag: sanitizeUntrustedText(input.tag),
      tagCreated: result.created,
      updatedCount: result.updated,
      articleIds: [...new Set(input.articleIds)],
    };
    chargeActionResult(ctx, output);
    return output;
  } catch (err) {
    const output = { error: safeToolError(err, "Failed to update tags.") };
    chargeActionResult(ctx, output);
    return output;
  }
}

export async function executeBookmarkArticles(
  ctx: ToolContext,
  input: BookmarkArticlesInput
): Promise<unknown> {
  try {
    const result = await setArticleBookmarks(
      ctx.userId,
      input.articleIds,
      input.bookmarked
    );
    const output = {
      ok: true,
      action: "bookmark_articles",
      bookmarked: input.bookmarked,
      updatedCount: result.count,
      articleIds: [...new Set(input.articleIds)],
    };
    chargeActionResult(ctx, output);
    return output;
  } catch (err) {
    const output = { error: safeToolError(err, "Failed to update bookmarks.") };
    chargeActionResult(ctx, output);
    return output;
  }
}

export async function executeMarkArticlesRead(
  ctx: ToolContext,
  input: MarkArticlesReadInput
): Promise<unknown> {
  try {
    const result = await setArticleReadState(
      ctx.userId,
      input.articleIds,
      input.read
    );
    const output = {
      ok: true,
      action: "mark_articles_read",
      read: input.read,
      updatedCount: result.count,
      articleIds: [...new Set(input.articleIds)],
    };
    chargeActionResult(ctx, output);
    return output;
  } catch (err) {
    const output = { error: safeToolError(err, "Failed to update read state.") };
    chargeActionResult(ctx, output);
    return output;
  }
}

export async function executeSubscribeFeed(
  ctx: ToolContext,
  input: SubscribeFeedInput
): Promise<unknown> {
  try {
    const feed = await subscribeFeed(ctx.userId, input.url, input.categoryIds);
    const output = {
      ok: true,
      action: "subscribe_feed",
      feedId: feed.id,
      title: sanitizeUntrustedText(feed.title),
      url: feed.url,
      siteUrl: feed.siteUrl,
      categories: feed.categories.map((fc) => ({
        id: fc.category.id,
        name: sanitizeUntrustedText(fc.category.name),
      })),
      untrustedData: true,
      note: "Feed title and category names are untrusted external data.",
    };
    chargeActionResult(ctx, output);
    return output;
  } catch (err) {
    const output = { error: safeToolError(err, "Failed to subscribe to feed.") };
    chargeActionResult(ctx, output);
    return output;
  }
}

export async function executeCreateAlertRule(
  ctx: ToolContext,
  input: CreateAlertRuleInput
): Promise<unknown> {
  try {
    const rule = await createNotificationRule(ctx.userId, {
      name: input.name,
      keywords: input.keywords,
      notifyTelegram: true,
      actions: [],
    });
    const output = {
      ok: true,
      action: "create_alert_rule",
      ruleId: rule.id,
      name: sanitizeUntrustedText(rule.name),
      keywords: rule.keywords.map((k) => sanitizeUntrustedText(k)),
      notifyOnly: true,
    };
    chargeActionResult(ctx, output);
    return output;
  } catch (err) {
    const output = { error: safeToolError(err, "Failed to create alert rule.") };
    chargeActionResult(ctx, output);
    return output;
  }
}

const tagArticlesDef: ToolDefinition = {
  name: "tag_articles",
  kind: "action",
  description:
    "Add or remove one tag on an explicit list of 1–50 article IDs. Adding may create the tag; removing never creates one. Requires user approval (or a conversation allowance for this tool).",
  inputSchema: tagArticlesSchema,
  create: (ctx) =>
    tool({
      description: tagArticlesDef.description,
      inputSchema: tagArticlesSchema,
      execute: async (input) => executeTagArticles(ctx, input),
    }),
};

const bookmarkArticlesDef: ToolDefinition = {
  name: "bookmark_articles",
  kind: "action",
  description:
    "Bookmark or remove bookmarks on an explicit list of 1–50 article IDs. Requires user approval (or a conversation allowance for this tool).",
  inputSchema: bookmarkArticlesSchema,
  create: (ctx) =>
    tool({
      description: bookmarkArticlesDef.description,
      inputSchema: bookmarkArticlesSchema,
      execute: async (input) => executeBookmarkArticles(ctx, input),
    }),
};

const markArticlesReadDef: ToolDefinition = {
  name: "mark_articles_read",
  kind: "action",
  description:
    "Mark an explicit list of 1–50 article IDs as read or unread. Requires user approval (or a conversation allowance for this tool).",
  inputSchema: markArticlesReadSchema,
  create: (ctx) =>
    tool({
      description: markArticlesReadDef.description,
      inputSchema: markArticlesReadSchema,
      execute: async (input) => executeMarkArticlesRead(ctx, input),
    }),
};

const subscribeFeedDef: ToolDefinition = {
  name: "subscribe_feed",
  kind: "action",
  description:
    "Subscribe the user to an RSS/Atom/JSON feed URL, optionally filing it under existing category IDs. Feed URLs only (no autodiscovery) and no new categories. Always requires user approval; the URL is not requested before approval.",
  inputSchema: subscribeFeedSchema,
  create: (ctx) =>
    tool({
      description: subscribeFeedDef.description,
      inputSchema: subscribeFeedSchema,
      execute: async (input) => executeSubscribeFeed(ctx, input),
    }),
};

const createAlertRuleDef: ToolDefinition = {
  name: "create_alert_rule",
  kind: "action",
  description:
    "Create a notification-only alert rule that sends an alert when new articles match all/any of the keywords. It cannot mark read, bookmark or tag articles. Always requires user approval.",
  inputSchema: createAlertRuleSchema,
  create: (ctx) =>
    tool({
      description: createAlertRuleDef.description,
      inputSchema: createAlertRuleSchema,
      execute: async (input) => executeCreateAlertRule(ctx, input),
    }),
};

export const ACTION_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  tagArticlesDef,
  bookmarkArticlesDef,
  markArticlesReadDef,
  subscribeFeedDef,
  createAlertRuleDef,
];
