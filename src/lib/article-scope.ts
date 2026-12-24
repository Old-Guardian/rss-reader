import type { Prisma } from "@prisma/client";
import { dayRangeInTz, resolveTimezone } from "@/lib/timezone";

// The sidebar lists feeds without a category under this pseudo-category id.
export const UNCATEGORIZED_ID = "uncategorized";

export interface ArticleScope {
  feedId?: string;
  categoryId?: string;
  tagId?: string;
  saved?: boolean;
  /**
   * Controls whether saved links (the per-user system feed) are included:
   * - undefined: legacy behavior (`isSystem: !!scope.saved`)
   * - "articles": ordinary feed articles only (`isSystem: false`)
   * - "saved": saved links only (`isSystem: true`)
   * - "all": both ordinary articles and saved links
   */
  sourceScope?: "articles" | "saved" | "all";
  search?: string;
  /**
   * Multiple keywords that must ALL match (each keyword must appear in at
   * least one searchable field). Distinct from `search`, which keeps the
   * legacy single-phrase behavior for the article list UI.
   */
  keywords?: string[];
  filter?: string;
  readStatus?: "all" | "read" | "unread";
  bookmarked?: boolean;
  publishedFrom?: Date | null;
  publishedTo?: Date | null;
  /** IANA timezone used to compute "today"; defaults to DEFAULT_TIMEZONE. */
  tz?: string | null;
  /**
   * For the Unread filter: articles read at/after this instant still count as
   * unread, keeping the result set stable while the user reads through it.
   */
  readSince?: Date | null;
}

function keywordMatchClause(keyword: string): Prisma.ArticleWhereInput {
  return {
    OR: [
      { title: { contains: keyword, mode: "insensitive" } },
      { content: { contains: keyword, mode: "insensitive" } },
      { summary: { contains: keyword, mode: "insensitive" } },
      { author: { contains: keyword, mode: "insensitive" } },
      { feed: { title: { contains: keyword, mode: "insensitive" } } },
    ],
  };
}

/**
 * Prisma where-clause for the article list views and assistant article search.
 * Shared by the list, its counters, "mark all as read" and the search_articles
 * tool so they all agree on scoping rules.
 *
 * `filter` is applied only when `applyFilter` is true; the counters need the
 * view without the Today/Unread toggle.
 */
export function buildArticleWhere(
  userId: string,
  scope: ArticleScope,
  applyFilter = true
): Prisma.ArticleWhereInput {
  // Saved (read-it-later) articles live in the per-user system feed; legacy
  // views exclude it unless `saved` is true. Tool search can opt into "all".
  const feed: Prisma.FeedWhereInput = { userId };
  if (scope.sourceScope === "articles") {
    feed.isSystem = false;
  } else if (scope.sourceScope === "saved") {
    feed.isSystem = true;
  } else if (scope.sourceScope === undefined) {
    feed.isSystem = !!scope.saved;
  }

  if (scope.categoryId === UNCATEGORIZED_ID) {
    feed.categories = { none: {} };
  } else if (scope.categoryId) {
    feed.categories = { some: { categoryId: scope.categoryId } };
  }

  const where: Prisma.ArticleWhereInput = { feed };
  const andClauses: Prisma.ArticleWhereInput[] = [];

  if (scope.feedId) where.feedId = scope.feedId;
  if (scope.tagId) where.tags = { some: { tagId: scope.tagId } };

  const search = scope.search?.trim();
  if (search) {
    where.OR = keywordMatchClause(search).OR;
  }

  if (scope.keywords && scope.keywords.length > 0) {
    for (const raw of scope.keywords) {
      const kw = raw.trim();
      if (kw) andClauses.push(keywordMatchClause(kw));
    }
  }

  if (scope.bookmarked === true) {
    andClauses.push({ bookmarks: { some: { userId } } });
  } else if (scope.bookmarked === false) {
    andClauses.push({ bookmarks: { none: { userId } } });
  }

  if (scope.publishedFrom || scope.publishedTo) {
    const dateRange: Prisma.DateTimeNullableFilter = {};
    if (scope.publishedFrom) dateRange.gte = scope.publishedFrom;
    if (scope.publishedTo) dateRange.lte = scope.publishedTo;
    const createdRange: Prisma.DateTimeFilter = {};
    if (scope.publishedFrom) createdRange.gte = scope.publishedFrom;
    if (scope.publishedTo) createdRange.lte = scope.publishedTo;
    andClauses.push({
      OR: [
        { publishedAt: dateRange },
        { publishedAt: null, createdAt: createdRange },
      ],
    });
  }

  if (applyFilter) {
    if (scope.filter === "unread") {
      if (scope.readSince) {
        andClauses.push({
          OR: [
            { readArticles: { none: { userId } } },
            { readArticles: { some: { userId, readAt: { gte: scope.readSince } } } },
          ],
        });
      } else {
        where.readArticles = { none: { userId } };
      }
    } else if (scope.filter === "today") {
      where.publishedAt = todayRange(scope.tz);
    }

    if (scope.readStatus === "read") {
      andClauses.push({ readArticles: { some: { userId } } });
    } else if (scope.readStatus === "unread") {
      andClauses.push({ readArticles: { none: { userId } } });
    }
  }

  if (andClauses.length > 0) {
    where.AND = andClauses;
  }

  return where;
}

export function todayRange(tz?: string | null): { gte: Date; lt: Date } {
  const { start, end } = dayRangeInTz(resolveTimezone(tz));
  return { gte: start, lt: end };
}
