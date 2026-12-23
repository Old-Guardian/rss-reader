"use client";

import { useEffect, useRef } from "react";
import { Check, FileText, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ArticleSearchResult } from "./types";

export function MentionMenu({
  listboxId,
  results,
  loading,
  activeIndex,
  attachedArticleIds,
  onHover,
  onSelect,
}: {
  listboxId: string;
  results: ArticleSearchResult[];
  loading: boolean;
  activeIndex: number;
  attachedArticleIds: Set<string>;
  onHover: (index: number) => void;
  onSelect: (result: ArticleSearchResult) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);

  // Keyboard navigation can move past the visible part of the list.
  useEffect(() => {
    listRef.current?.children[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  return (
    <div
      // Pressing the header or scrollbar must not blur the textarea, which
      // would close the menu.
      onMouseDown={(e) => e.preventDefault()}
      className="absolute bottom-full left-0 right-0 z-30 mb-1 overflow-hidden rounded-lg border border-border bg-background shadow-lg"
    >
      <div className="flex items-center gap-1.5 border-b border-border bg-muted/40 px-2.5 py-1.5 text-[10.5px] text-muted-foreground">
        {loading ? (
          <>
            <Loader2 size={11} className="animate-spin" aria-hidden />
            Searching articles…
          </>
        ) : results.length === 0 ? (
          "No articles found"
        ) : (
          "Attach an article"
        )}
      </div>
      <ul
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label="Article suggestions"
        aria-busy={loading}
        className="max-h-64 overflow-y-auto py-1"
      >
        {results.map((result, index) => {
          const attached = attachedArticleIds.has(result.id);
          const active = index === activeIndex;
          return (
            <li
              key={result.id}
              id={`${listboxId}-option-${index}`}
              role="option"
              aria-selected={active}
              onMouseDown={(e) => {
                // Keep focus in the textarea and insert at its caret.
                e.preventDefault();
                onSelect(result);
              }}
              onMouseEnter={() => onHover(index)}
              className={cn(
                "flex cursor-pointer items-start gap-2 px-2.5 py-1.5 text-left text-xs",
                active ? "bg-primary/10 text-foreground" : "text-foreground/85"
              )}
            >
              <FileText
                size={12}
                className="mt-0.5 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium" title={result.title}>
                  {result.title}
                </span>
                <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground">
                  {result.sourceName && (
                    <span className="truncate" title={result.sourceName}>
                      {result.sourceName}
                    </span>
                  )}
                  {result.isSaved && (
                    <span className="shrink-0 rounded bg-muted px-1 text-[9.5px]">
                      Saved
                    </span>
                  )}
                </span>
              </span>
              {attached && (
                <span className="mt-0.5 inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/15 px-1 py-0.5 text-[9.5px] font-medium text-primary">
                  <Check size={9} aria-hidden />
                  Attached
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
