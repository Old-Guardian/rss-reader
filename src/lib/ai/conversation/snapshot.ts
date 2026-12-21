import * as cheerio from "cheerio";
import { prisma } from "@/lib/prisma";

const MAX_SNAPSHOT_CHARS = 1_000_000;

/**
 * Convert HTML article content to plain text while preserving paragraph breaks (I10).
 */
export function htmlToPlainText(html: string): string {
  if (!html) return "";
  const $ = cheerio.load(html);
  $("script, style, noscript, iframe, svg").remove();

  // Preserve block-level newlines before extracting text
  $("br").replaceWith("\n");
  $("p, div, h1, h2, h3, h4, h5, h6, li, blockquote, pre, tr").each((_, el) => {
    $(el).append("\n\n");
  });

  const text = $.text()
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text.length > MAX_SNAPSHOT_CHARS
    ? text.slice(0, MAX_SNAPSHOT_CHARS)
    : text;
}

/**
 * Snapshot the requested user-owned articles onto a conversation, skipping any
 * article already attached to that conversation (ADR 0002, I9, I10).
 */
export async function snapshotArticlesForConversation(
  conversationId: string,
  userId: string,
  articleIds: string[]
): Promise<number> {
  const uniqueIds = [...new Set(articleIds.filter(Boolean))];
  if (uniqueIds.length === 0) return 0;

  const existing = await prisma.conversationContextItem.findMany({
    where: {
      conversationId,
      articleId: { in: uniqueIds },
    },
    select: { articleId: true },
  });
  const alreadyAttached = new Set(
    existing.map((e) => e.articleId).filter((id): id is string => Boolean(id))
  );

  const missingIds = uniqueIds.filter((id) => !alreadyAttached.has(id));
  if (missingIds.length === 0) return 0;

  const articles = await prisma.article.findMany({
    where: {
      id: { in: missingIds },
      feed: { userId },
    },
    select: {
      id: true,
      title: true,
      url: true,
      content: true,
      summary: true,
      feed: { select: { title: true } },
    },
  });

  if (articles.length === 0) return 0;

  await prisma.conversationContextItem.createMany({
    data: articles.map((a) => {
      const raw = a.content || a.summary || "";
      return {
        conversationId,
        kind: "article",
        articleId: a.id,
        title: a.title,
        url: a.url || null,
        sourceName: a.feed.title || null,
        content: htmlToPlainText(raw),
      };
    }),
  });

  return articles.length;
}
