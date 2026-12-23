import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { estimateTokens } from "@/lib/ai/conversation/prompt";

const MAX_RESULTS = 10;
const MAX_QUERY_CHARS = 200;

const ARTICLE_SEARCH_SELECT = {
  id: true,
  title: true,
  url: true,
  content: true,
  summary: true,
  feed: { select: { title: true, isSystem: true } },
} satisfies Prisma.ArticleSelect;

type SearchArticle = Prisma.ArticleGetPayload<{
  select: typeof ARTICLE_SEARCH_SELECT;
}>;

/**
 * Cheap HTML-to-text strip for token estimates while typing. The real
 * snapshot uses cheerio; this only needs to be close enough and stay cheap.
 */
function stripHtmlLite(raw: string): string {
  return raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ");
}

function estimatedArticleTokens(article: SearchArticle): number {
  const raw = article.content || article.summary || "";
  return estimateTokens(stripHtmlLite(raw));
}

function toSearchResult(article: SearchArticle) {
  return {
    id: article.id,
    title: article.title,
    url: article.url,
    sourceName: article.feed.title || null,
    isSaved: Boolean(article.feed.isSystem),
    estimatedTokens: estimatedArticleTokens(article),
  };
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const userId = session.user.id;
    const { searchParams } = new URL(req.url);
    const q = (searchParams.get("q") || "").trim().slice(0, MAX_QUERY_CHARS);
    const currentArticleId =
      searchParams.get("currentArticleId")?.trim() || null;

    if (q) {
      const articles = await prisma.article.findMany({
        where: {
          feed: { userId },
          OR: [
            { title: { contains: q, mode: "insensitive" } },
            { feed: { title: { contains: q, mode: "insensitive" } } },
          ],
        },
        select: ARTICLE_SEARCH_SELECT,
        orderBy: [{ createdAt: "desc" }, { seq: "desc" }],
        take: MAX_RESULTS,
      });
      return NextResponse.json({ data: articles.map(toSearchResult) });
    }

    // Empty query: the current article first (when it is the user's), then
    // the most recent articles.
    let current: SearchArticle | null = null;
    if (currentArticleId) {
      current = await prisma.article.findFirst({
        where: { id: currentArticleId, feed: { userId } },
        select: ARTICLE_SEARCH_SELECT,
      });
    }

    const recent = await prisma.article.findMany({
      where: {
        feed: { userId },
        ...(current ? { id: { not: current.id } } : {}),
      },
      select: ARTICLE_SEARCH_SELECT,
      orderBy: [{ createdAt: "desc" }, { seq: "desc" }],
      take: current ? MAX_RESULTS - 1 : MAX_RESULTS,
    });

    return NextResponse.json({
      data: [
        ...(current ? [toSearchResult(current)] : []),
        ...recent.map(toSearchResult),
      ],
    });
  } catch (error) {
    console.error("Article search error:", error);
    return NextResponse.json(
      { error: "Failed to search articles" },
      { status: 500 }
    );
  }
}
