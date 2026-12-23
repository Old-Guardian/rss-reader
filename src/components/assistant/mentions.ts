import type { CurrentArticleInfo } from "./types";

/** An article the composer text refers to as "@Title". */
export interface MentionTarget {
  /** Key of the chip this mention stands for. */
  key: string;
  title: string;
  articleId: string | null;
  article?: CurrentArticleInfo;
}

export interface MentionSegment {
  start: number;
  end: number;
  key: string;
}

/** The exact text a mention of this title has in the composer. */
export function mentionText(title: string): string {
  return `@${(title || "Untitled").replace(/\s+/g, " ").trim()}`;
}

/**
 * Find the known mentions in `text`. Reading them from the text, instead of
 * tracking positions, keeps undo, paste and restored drafts correct.
 * `skipStart` is the "@" still being typed as a search, which is not one yet.
 */
export function findMentions(
  text: string,
  targets: Iterable<MentionTarget>,
  skipStart: number | null = null
): MentionSegment[] {
  // Longest first, so "@AI news" is not read as "@AI".
  const candidates = [...targets]
    .map((t) => ({ key: t.key, text: mentionText(t.title) }))
    .sort((a, b) => b.text.length - a.text.length);
  const segments: MentionSegment[] = [];
  const used = new Set<string>();

  let at = text.indexOf("@");
  while (at !== -1) {
    let next = at + 1;
    if (at !== skipStart) {
      const matches = candidates.filter((c) => text.startsWith(c.text, at));
      const longest = matches.filter((c) => c.text === matches[0].text);
      // Articles can share a title: give each its own occurrence.
      const match = longest.find((c) => !used.has(c.key)) ?? longest[0];
      if (match) {
        used.add(match.key);
        next = at + match.text.length;
        segments.push({ start: at, end: next, key: match.key });
      }
    }
    at = text.indexOf("@", next);
  }
  return segments;
}
