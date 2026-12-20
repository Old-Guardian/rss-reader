/**
 * One-off maintenance script to repair articles truncated by the legacy
 * 100,000-char RSS limit or 200,000-char full-text scrape limit.
 *
 * Defaults to dry-run preview (no DB writes). Pass `--apply` to update
 * `Article.content` only (read state, bookmarks, highlights and tags are kept).
 *
 * Usage (on host, not inside the Docker image):
 *   npx tsx --env-file=.env scripts/oneoff/refetch-truncated.ts
 *   npx tsx --env-file=.env scripts/oneoff/refetch-truncated.ts --apply
 */

import { prisma } from "@/lib/prisma";
import { parseFeed, type ParsedFeedItem } from "@/lib/rss/parser";
import { scrapeFullText } from "@/lib/rss/scraper";

const LEGACY_LIMITS = [100_000, 200_000];
const APPLY = process.argv.includes("--apply");

type PreviewRow = {
  title: string;
  oldLen: number;
  newLen: string;
  source: string;
  action: string;
};

function findFeedItem(
  items: ParsedFeedItem[],
  article: { guid: string | null; url: string }
): ParsedFeedItem | undefined {
  if (article.guid) {
    const byGuid = items.find((item) => item.guid === article.guid);
    if (byGuid) return byGuid;
  }
  if (article.url) {
    return items.find((item) => item.url === article.url);
  }
  return undefined;
}

function truncateLabel(text: string, maxLen = 40): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

async function main() {
  let hasFailure = false;

  try {
    const matchedIds = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Article" WHERE length(content) IN (${LEGACY_LIMITS[0]}, ${LEGACY_LIMITS[1]})
    `;

    if (matchedIds.length === 0) {
      console.log("No articles found at legacy truncation lengths (100000 / 200000).");
      return;
    }

    const articles = await prisma.article.findMany({
      where: { id: { in: matchedIds.map((r) => r.id) } },
      select: {
        id: true,
        title: true,
        url: true,
        guid: true,
        content: true,
        feed: {
          select: {
            id: true,
            url: true,
            title: true,
            scrapeFullText: true,
          },
        },
      },
      orderBy: [{ feedId: "asc" }, { publishedAt: "desc" }],
    });

    const byFeed = new Map<string, typeof articles>();
    for (const article of articles) {
      const list = byFeed.get(article.feed.id) ?? [];
      list.push(article);
      byFeed.set(article.feed.id, list);
    }

    const rows: PreviewRow[] = [];
    const updates: Array<{ id: string; title: string; content: string }> = [];

    for (const feedArticles of byFeed.values()) {
      const feed = feedArticles[0].feed;
      let feedItems: ParsedFeedItem[] = [];
      let feedError: string | null = null;

      try {
        const parsed = await parseFeed(feed.url);
        feedItems = parsed.items;
      } catch (err) {
        hasFailure = true;
        feedError = err instanceof Error ? err.message : String(err);
      }

      for (const article of feedArticles) {
        const oldLen = article.content?.length ?? 0;
        const item = feedError ? undefined : findFeedItem(feedItems, article);

        let bestContent: string | null = item?.content ?? null;
        let source = bestContent ? "feed" : "-";
        let scrapeError: string | null = null;

        if (feed.scrapeFullText && article.url) {
          try {
            const scraped = await scrapeFullText(article.url);
            if (scraped && (!bestContent || scraped.length > bestContent.length)) {
              bestContent = scraped;
              source = "scrape";
            } else if (!scraped && !bestContent) {
              scrapeError = "scrape returned empty content";
            }
          } catch (err) {
            hasFailure = true;
            scrapeError = err instanceof Error ? err.message : String(err);
          }
        }

        if (!bestContent) {
          const reason = feedError
            ? `feed fetch failed: ${feedError}`
            : scrapeError
              ? `scrape failed: ${scrapeError}`
              : "not found in feed";
          rows.push({
            title: truncateLabel(article.title),
            oldLen,
            newLen: "-",
            source,
            action: `skip (${reason})`,
          });
          continue;
        }

        if (bestContent.length <= oldLen) {
          rows.push({
            title: truncateLabel(article.title),
            oldLen,
            newLen: String(bestContent.length),
            source,
            action: "skip (not longer than stored content)",
          });
          continue;
        }

        updates.push({ id: article.id, title: article.title, content: bestContent });
        rows.push({
          title: truncateLabel(article.title),
          oldLen,
          newLen: String(bestContent.length),
          source,
          action: APPLY ? "update" : "would update",
        });
      }
    }

    console.table(rows);

    if (!APPLY) {
      console.log(
        `Preview complete: ${updates.length} article(s) would be updated, ${rows.length - updates.length} skipped. Re-run with --apply to write changes.`
      );
      return;
    }

    let updatedCount = 0;
    for (const u of updates) {
      try {
        await prisma.article.update({
          where: { id: u.id },
          data: { content: u.content },
        });
        updatedCount += 1;
      } catch (err) {
        hasFailure = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Failed to update "${u.title}" (${u.id}): ${msg}`);
      }
    }

    console.log(
      `Apply complete: ${updatedCount}/${updates.length} article(s) updated, ${rows.length - updates.length} skipped.`
    );
  } finally {
    await prisma.$disconnect();
    if (hasFailure) {
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
