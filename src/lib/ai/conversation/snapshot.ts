import * as cheerio from "cheerio";
import { prisma } from "@/lib/prisma";
import { estimateTokens } from "./budget";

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

export interface PreparedArticleSnapshot {
  articleId: string;
  title: string;
  url: string | null;
  sourceName: string | null;
  content: string;
  estimatedTokens: number;
}

/**
 * Read-only half of article snapshotting: load the requested user-owned
 * articles and turn them into plain-text context item payloads (ADR 0002).
 * The caller decides which ones are still needed after computing what remains
 * in the conversation, and inserts them inside its transaction.
 */
export async function prepareArticleSnapshots(
  userId: string,
  articleIds: string[]
): Promise<PreparedArticleSnapshot[]> {
  const uniqueIds = [...new Set(articleIds.filter(Boolean))];
  if (uniqueIds.length === 0) return [];

  const articles = await prisma.article.findMany({
    where: {
      id: { in: uniqueIds },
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

  const byId = new Map(articles.map((a) => [a.id, a]));

  return uniqueIds.flatMap((id) => {
    const a = byId.get(id);
    if (!a) return [];
    const raw = a.content || a.summary || "";
    const content = htmlToPlainText(raw);
    return [
      {
        articleId: a.id,
        title: a.title,
        url: a.url || null,
        sourceName: a.feed.title || null,
        content,
        estimatedTokens: estimateTokens(content),
      },
    ];
  });
}
