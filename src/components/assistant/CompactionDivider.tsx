"use client";

import { ChevronRight } from "lucide-react";
import type { ConversationCompactionDTO } from "./types";

export function CompactionDivider({
  compaction,
}: {
  compaction: ConversationCompactionDTO;
}) {
  const hasUsage =
    compaction.inputTokens != null ||
    compaction.outputTokens != null ||
    compaction.reasoningTokens != null;

  return (
    <details className="group my-2">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-1 text-[11px] text-muted-foreground hover:text-foreground">
        <span className="h-px flex-1 bg-border" aria-hidden />
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 font-medium">
          <ChevronRight
            size={11}
            className="transition-transform group-open:rotate-90"
            aria-hidden
          />
          Earlier messages compacted
        </span>
        <span className="h-px flex-1 bg-border" aria-hidden />
      </summary>
      <div className="mt-1.5 rounded-lg border border-border bg-muted/30 px-3 py-2 text-[12px] leading-relaxed text-muted-foreground">
        <div className="whitespace-pre-wrap">{compaction.summary}</div>
        {(compaction.modelLabel || hasUsage) && (
          <p className="mt-1.5 text-[10.5px] text-muted-foreground/80">
            {compaction.modelLabel}
            {hasUsage && (
              <span className={compaction.modelLabel ? "ml-1.5" : undefined}>
                {compaction.inputTokens ?? "—"} in · {compaction.outputTokens ?? "—"} out
                {compaction.reasoningTokens
                  ? ` · ${compaction.reasoningTokens} reasoning`
                  : ""}
              </span>
            )}
          </p>
        )}
      </div>
    </details>
  );
}
