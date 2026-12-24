/**
 * Shared, user-scoped library write operations used by both the HTTP routes
 * and the assistant action tools. Each function validates ownership, performs
 * the write, and invalidates sidebar caches. Server-side only.
 */
import { prisma } from "@/lib/prisma";
import { cacheDel } from "@/lib/redis";
import { parseFeed } from "@/lib/rss/parser";
import { storeNewItems } from "@/lib/rss/refresh";
import { validateFeedUrl } from "@/lib/utils/url-validator";

export class LibraryActionError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "LibraryActionError";
    this.status = status;
  }
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
}

async function assertOwnedArticles(
  userId: string,
  articleIds: string[],
  opts: { ignoreMissing?: boolean } = {}
): Promise<string[]> {
  const ids = uniqueIds(articleIds);
  if (ids.length === 0) {
    if (opts.ignoreMissing) return [];
    throw new LibraryActionError("Article not found", 404);
  }
  const owned = await prisma.article.findMany({
    where: { id: { in: ids }, feed: { userId } },
    select: { id: true },
  });
  const ownedIds = new Set(owned.map((a) => a.id));
  if (!opts.ignoreMissing && ownedIds.size !== ids.length) {
    throw new LibraryActionError("Article not found", 404);
  }
  return ids.filter((id) => ownedIds.has(id));
}

export async function setTagOnArticles(opts: {
  userId: string;
  articleIds: string[];
  tagId?: string;
  tagName?: string;
  operation: "add" | "remove";
}): Promise<{
  tag: { id: string; name: string } | null;
  created: boolean;
  updated: number;
}> {
  const userId = opts.userId;
  const ids = uniqueIds(opts.articleIds);
  const ownedIds = await assertOwnedArticles(userId, ids);

  let tag: { id: string; name: string } | null = null;
  let created = false;

  if (opts.tagId) {
    tag = await prisma.tag.findFirst({
      where: { id: opts.tagId, userId },
      select: { id: true, name: true },
    });
    if (!tag) throw new LibraryActionError("Tag not found", 404);
  } else if (opts.tagName && opts.tagName.trim().length > 0) {
    const name = opts.tagName.trim().slice(0, 50);
    const existing = await prisma.tag.findUnique({
      where: { userId_name: { userId, name } },
      select: { id: true, name: true },
    });
    if (existing) {
      tag = existing;
    } else if (opts.operation === "add") {
      tag = await prisma.tag.upsert({
        where: { userId_name: { userId, name } },
        create: { userId, name },
        update: {},
        select: { id: true, name: true },
      });
      created = true;
    } else {
      // Removing a tag that does not exist is a no-op and must never create it.
      return { tag: null, created: false, updated: 0 };
    }
  } else {
    throw new LibraryActionError("tagId or tagName is required", 400);
  }

  let updated = 0;
  if (opts.operation === "remove") {
    const result = await prisma.articleTag.deleteMany({
      where: { articleId: { in: ownedIds }, tagId: tag.id },
    });
    updated = result.count;
  } else {
    const result = await prisma.articleTag.createMany({
      data: ownedIds.map((articleId) => ({ articleId, tagId: tag!.id })),
      skipDuplicates: true,
    });
    updated = result.count;
  }

  await cacheDel("sidebar:*");
  return { tag, created, updated };
}

export async function setArticleBookmarks(
  userId: string,
  articleIds: string[],
  bookmarked: boolean
): Promise<{ count: number; ids: string[] }> {
  const ids = await assertOwnedArticles(userId, articleIds);
  let count = 0;
  if (bookmarked) {
    const result = await prisma.bookmark.createMany({
      data: ids.map((articleId) => ({ userId, articleId })),
      skipDuplicates: true,
    });
    count = result.count;
  } else {
    const result = await prisma.bookmark.deleteMany({
      where: { userId, articleId: { in: ids } },
    });
    count = result.count;
  }
  await cacheDel("sidebar:*");
  return { count, ids };
}

export async function toggleArticleBookmark(
  userId: string,
  articleId: string
): Promise<{ bookmarked: boolean; created: boolean }> {
  const owned = await assertOwnedArticles(userId, [articleId]);
  if (owned.length === 0) throw new LibraryActionError("Article not found", 404);

  const existing = await prisma.bookmark.findUnique({
    where: { userId_articleId: { userId, articleId } },
    select: { id: true },
  });

  if (existing) {
    await prisma.bookmark.delete({ where: { id: existing.id } });
    await cacheDel("sidebar:*");
    return { bookmarked: false, created: false };
  }

  await prisma.bookmark.create({ data: { userId, articleId } });
  await cacheDel("sidebar:*");
  return { bookmarked: true, created: true };
}

export async function setArticleReadState(
  userId: string,
  articleIds: string[],
  read: boolean,
  opts: { ignoreMissing?: boolean } = {}
): Promise<{ count: number; ids: string[] }> {
  const ids = await assertOwnedArticles(userId, articleIds, opts);
  let count = 0;
  if (read) {
    const result = await prisma.readArticle.createMany({
      data: ids.map((articleId) => ({ userId, articleId })),
      skipDuplicates: true,
    });
    count = result.count;
  } else {
    const result = await prisma.readArticle.deleteMany({
      where: { userId, articleId: { in: ids } },
    });
    count = result.count;
  }
  await cacheDel("sidebar:*");
  return { count, ids };
}

export async function subscribeFeed(
  userId: string,
  url: string,
  categoryIds?: string[]
) {
  const existingFeed = await prisma.feed.findUnique({
    where: { url_userId: { url, userId } },
    select: { id: true },
  });
  if (existingFeed) {
    throw new LibraryActionError("This feed is already added", 409);
  }

  const requestedCategoryIds = categoryIds ?? [];
  if (requestedCategoryIds.length) {
    const ownedCount = await prisma.category.count({
      where: { id: { in: requestedCategoryIds }, userId },
    });
    if (ownedCount !== requestedCategoryIds.length) {
      throw new LibraryActionError("Invalid category", 400);
    }
  }

  const validation = validateFeedUrl(url);
  if (!validation.valid) {
    throw new LibraryActionError(validation.error ?? "Invalid URL", 400);
  }

  const parsedFeed = await parseFeed(url);

  let faviconUrl: string | null = null;
  try {
    const domain = new URL(parsedFeed.siteUrl || url).hostname;
    faviconUrl = `https://www.google.com/s2/favicons?domain=${domain}&sz=32`;
  } catch {
    // ignore URL parsing errors
  }

  const created = await prisma.feed.create({
    data: {
      url,
      title: parsedFeed.title,
      siteUrl: parsedFeed.siteUrl,
      description: parsedFeed.description,
      imageUrl: parsedFeed.imageUrl,
      language: parsedFeed.language,
      faviconUrl,
      lastFetched: new Date(),
      userId,
      categories: requestedCategoryIds.length
        ? { create: requestedCategoryIds.map((categoryId) => ({ categoryId })) }
        : undefined,
    },
    select: { id: true },
  });

  // Same insert path as refresh: maps enclosures and tolerates duplicate
  // guids within the feed (a nested create would fail the whole add).
  try {
    await storeNewItems(created.id, parsedFeed.items);
  } catch (err) {
    // Don't leave a half-added feed behind (a retry would then report
    // "already added").
    await prisma.feed.delete({ where: { id: created.id } }).catch(() => {});
    throw err;
  }

  const feed = await prisma.feed.findUniqueOrThrow({
    where: { id: created.id },
    include: {
      _count: { select: { articles: true } },
      categories: {
        include: {
          category: {
            select: { id: true, name: true, slug: true, icon: true, color: true },
          },
        },
      },
    },
  });

  await cacheDel("sidebar:*");
  return feed;
}

export async function createNotificationRule(
  userId: string,
  input: {
    name: string;
    keywords: string[];
    notifyTelegram?: boolean;
    actions?: Array<"markRead" | "star" | "tag">;
    tagName?: string;
  }
) {
  const count = await prisma.notificationRule.count({ where: { userId } });
  if (count >= 50) {
    throw new LibraryActionError("Maximum 50 rules allowed", 400);
  }

  return prisma.notificationRule.create({
    data: {
      userId,
      name: input.name,
      keywords: input.keywords,
      notifyTelegram: input.notifyTelegram ?? true,
      actions: input.actions ?? [],
      tagName: input.actions?.includes("tag") ? input.tagName ?? null : null,
    },
  });
}
