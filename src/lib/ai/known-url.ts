/**
 * Server-side URL matching for the assistant's fetch_url approval rule.
 * A URL is "known" (no approval needed) only when the exact normalized URL
 * (after WHATWG URL normalization with the fragment removed) is:
 *   (a) one of the user's article URLs,
 *   (b) a link extracted from an article's content/summary, or
 *   (c) a URL extracted from a user message in this conversation.
 * Matching is always full-string equality; errors default to "not known"
 * (which means asking the user).
 */
import * as cheerio from "cheerio";
import { prisma } from "@/lib/prisma";

const URL_IN_TEXT_REGEX =
  /https?:\/\/[^\s<>"'`，。；：！？、（）【】《》「」『』“”‘’]+/gi;

const MAX_ARTICLES_FOR_URL_MATCH = 500;
const MAX_ARTICLE_CONTENT_CANDIDATES = 50;
const MAX_USER_MESSAGES_FOR_URL_MATCH = 500;

/**
 * Normalize a URL for exact comparison: WHATWG URL normalization, http(s)
 * only, fragment removed. Returns null for invalid/non-http(s) URLs.
 */
export function normalizeComparableUrl(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function trimTrailingUrlPunctuation(raw: string): string {
  let value = raw;
  while (value.length > 0) {
    const last = value[value.length - 1];
    if (/[.,;:!?…*_~]/.test(last)) {
      value = value.slice(0, -1);
      continue;
    }
    // Quotes / CJK closing brackets.
    if (/["'”’»」』】》〉）]/.test(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (value.match(/\(/g) ?? []).length;
      const closes = (value.match(/\)/g) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (value.match(/\[/g) ?? []).length;
      const closes = (value.match(/\]/g) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    if (last === "}") {
      const opens = (value.match(/\{/g) ?? []).length;
      const closes = (value.match(/\}/g) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return value;
}

/**
 * Extract http(s) URLs from plain text, trimming trailing ASCII and CJK
 * punctuation and unbalanced closing brackets.
 */
export function extractUrlsFromText(text: string): string[] {
  if (!text) return [];
  const urls: string[] = [];
  const matches = text.match(URL_IN_TEXT_REGEX) ?? [];
  for (const match of matches) {
    const trimmed = trimTrailingUrlPunctuation(match);
    if (trimmed && /^https?:\/\//i.test(trimmed)) urls.push(trimmed);
  }
  return urls;
}

function resolveLinkHref(href: string, baseUrl: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || /^(javascript|data|mailto|tel):/i.test(trimmed)) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

function articleContainsKnownUrl(
  article: { url: string; content: string | null; summary: string | null },
  target: string
): boolean {
  const rawHtml = `${article.content ?? ""}\n${article.summary ?? ""}`;
  if (!rawHtml.trim()) return false;

  const $ = cheerio.load(rawHtml);
  $("script, style, noscript, template").remove();

  // Extract anchor links resolved against the article URL.
  const anchors = $("a[href]");
  for (let i = 0; i < anchors.length; i++) {
    const href = $(anchors[i]).attr("href");
    if (!href) continue;
    const resolved = resolveLinkHref(href, article.url);
    if (resolved && normalizeComparableUrl(resolved) === target) return true;
  }

  // Extract plain-text URLs (decoded text) from the same HTML.
  const text = $.root().text();
  for (const candidate of extractUrlsFromText(text)) {
    if (normalizeComparableUrl(candidate) === target) return true;
  }
  return false;
}

/**
 * Check whether `rawUrl` is a known URL for this user/conversation under the
 * exact-match approval rule. Any error returns false (ask the user).
 */
export async function isKnownUrlForUser(opts: {
  userId: string;
  conversationId: string | null;
  rawUrl: string;
}): Promise<boolean> {
  try {
    const target = normalizeComparableUrl(opts.rawUrl);
    if (!target) return false;
    const parsed = new URL(target);

    const rawTrimmed = opts.rawUrl.trim();
    // Host + path without the query narrows DB candidates; the final compare
    // below is always full normalized URL equality.
    const hostPath = `${parsed.host}${parsed.pathname}`;

    // (a) Article URLs.
    const articleCandidates = await prisma.article.findMany({
      where: {
        feed: { userId: opts.userId },
        OR: [
          { url: rawTrimmed },
          { url: target },
          ...(hostPath
            ? [{ url: { contains: hostPath, mode: "insensitive" as const } }]
            : []),
        ],
      },
      select: { url: true },
      take: MAX_ARTICLES_FOR_URL_MATCH,
    });
    for (const row of articleCandidates) {
      if (normalizeComparableUrl(row.url) === target) return true;
    }

    // (b) Links inside article content/summary. A bare host is usually written
    // without the trailing slash that normalization adds.
    const { pathname } = parsed;
    const absolute = pathname === "/" ? parsed.host : hostPath;
    const mentions = (value: string) => {
      const contains = { contains: value, mode: "insensitive" as const };
      return [{ content: contains }, { summary: contains }];
    };
    const candidateFilters = [
      { OR: mentions(absolute) },
      // Relative links only resolve to this host in articles from this host.
      ...(pathname !== "/"
        ? [
            {
              url: { contains: parsed.host, mode: "insensitive" as const },
              OR: mentions(pathname.slice(pathname.lastIndexOf("/") + 1) || pathname),
            },
          ]
        : []),
    ];
    for (const filter of candidateFilters) {
      const candidates = await prisma.article.findMany({
        where: { feed: { userId: opts.userId }, ...filter },
        select: { url: true, content: true, summary: true },
        orderBy: [{ createdAt: "desc" }, { seq: "desc" }],
        take: MAX_ARTICLE_CONTENT_CANDIDATES,
      });
      for (const article of candidates) {
        if (articleContainsKnownUrl(article, target)) return true;
      }
    }

    // (c) URLs in user-role messages of this conversation.
    if (opts.conversationId) {
      const userMessages = await prisma.conversationMessage.findMany({
        where: {
          conversationId: opts.conversationId,
          role: "user",
          conversation: { userId: opts.userId },
        },
        select: { parts: true },
        orderBy: { seq: "desc" },
        take: MAX_USER_MESSAGES_FOR_URL_MATCH,
      });
      for (const msg of userMessages) {
        if (!Array.isArray(msg.parts)) continue;
        for (const part of msg.parts) {
          if (
            part &&
            typeof part === "object" &&
            (part as { type?: unknown }).type === "text" &&
            typeof (part as { text?: unknown }).text === "string"
          ) {
            for (const candidate of extractUrlsFromText(
              (part as { text: string }).text
            )) {
              if (normalizeComparableUrl(candidate) === target) return true;
            }
          }
        }
      }
    }

    return false;
  } catch {
    return false;
  }
}
