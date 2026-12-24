"use client";

import Link from "next/link";
import { Loader2, Minimize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { NextRequestEstimate } from "@/lib/ai/conversation/budget";

function formatTokens(value: number): string {
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(value));
}

function BreakdownRow({
  label,
  value,
  estimated,
}: {
  label: string;
  value: number;
  estimated?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2 text-[11.5px]">
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums text-foreground">
        {estimated ? "~" : ""}
        {value.toLocaleString()}
      </span>
    </div>
  );
}

export function ContextUsageMeter({
  estimate,
  canCompact,
  isBusy,
  isEditing,
  waitingForApproval = false,
  compacting,
  open,
  onOpenChange,
  onCompactNow,
}: {
  estimate: NextRequestEstimate;
  canCompact: boolean;
  isBusy: boolean;
  isEditing: boolean;
  waitingForApproval?: boolean;
  compacting: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompactNow: () => void;
}) {
  const { total, estimated, budget, ratio, isHigh, breakdown } = estimate;
  const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const rawPct = Math.round(ratio * 100);
  const usedLabel = `${estimated ? "~" : ""}${formatTokens(total)}`;
  const contextLabel = `${budget.contextKnown ? "" : "~"}${formatTokens(budget.contextLength)}`;
  const barColor =
    total > budget.contextLength
      ? "bg-destructive"
      : isHigh
        ? "bg-amber-500"
        : "bg-primary";

  const compactDisabled =
    isBusy || isEditing || waitingForApproval || !canCompact;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`Context usage: ${estimated ? "approximately " : ""}${formatTokens(total)} of ${budget.contextKnown ? "" : "assumed "}${formatTokens(budget.contextLength)} tokens (${rawPct}%)`}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-input bg-background px-1.5 text-[10.5px] tabular-nums text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30",
              isHigh && "border-amber-500/50 text-amber-700 dark:text-amber-400",
              total > budget.contextLength && "border-destructive/60 text-destructive"
            )}
          />
        }
      >
        <span className="whitespace-nowrap">
          {usedLabel} / {contextLabel}
        </span>
        <span
          aria-hidden
          className="h-1.5 w-8 overflow-hidden rounded-full bg-muted"
        >
          <span
            className={cn("block h-full rounded-full transition-all", barColor)}
            style={{ width: `${pct}%` }}
          />
        </span>
      </PopoverTrigger>

      <PopoverContent side="top" align="end" className="w-72 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-semibold text-foreground">Context usage</p>
          <span
            className={cn(
              "text-[11px] font-medium tabular-nums text-muted-foreground",
              isHigh && "text-amber-700 dark:text-amber-400",
              total > budget.contextLength && "text-destructive"
            )}
          >
            {estimated ? "~" : ""}
            {rawPct}%
          </span>
        </div>

        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={cn("h-full rounded-full transition-all", barColor)}
            style={{ width: `${pct}%` }}
          />
        </div>

        {!budget.contextKnown && (
          <p className="rounded-md bg-muted/60 px-2 py-1.5 text-[11px] leading-snug text-muted-foreground">
            Context length is unknown (assuming 128k). Set it in{" "}
            <Link
              href="/settings?tab=ai"
              className="font-medium text-primary underline underline-offset-2"
            >
              Settings → AI provider
            </Link>
            .
          </p>
        )}

        <div className="space-y-1">
          {!estimated ? (
            <>
              <BreakdownRow
                label="Last reply input"
                value={breakdown.lastInput ?? 0}
              />
              <BreakdownRow
                label="Last reply text"
                value={breakdown.lastReply ?? 0}
                estimated
              />
              {(breakdown.draft ?? 0) > 0 && (
                <BreakdownRow
                  label="Draft message"
                  value={breakdown.draft}
                  estimated
                />
              )}
              {(breakdown.newItems ?? 0) > 0 && (
                <BreakdownRow
                  label="New articles"
                  value={breakdown.newItems ?? 0}
                  estimated
                />
              )}
            </>
          ) : (
            <>
              <BreakdownRow
                label="Instructions"
                value={breakdown.instructions ?? 0}
                estimated
              />
              {(breakdown.contextItems ?? 0) > 0 && (
                <BreakdownRow
                  label="Context items"
                  value={breakdown.contextItems ?? 0}
                  estimated
                />
              )}
              {(breakdown.summary ?? 0) > 0 && (
                <BreakdownRow
                  label="Compaction summary"
                  value={breakdown.summary ?? 0}
                  estimated
                />
              )}
              {(breakdown.history ?? 0) > 0 && (
                <BreakdownRow
                  label="Uncompacted history"
                  value={breakdown.history ?? 0}
                  estimated
                />
              )}
              {(breakdown.draft ?? 0) > 0 && (
                <BreakdownRow
                  label="Draft message"
                  value={breakdown.draft}
                  estimated
                />
              )}
            </>
          )}

          <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-border pt-1.5 text-[11.5px] font-medium">
            <span className="text-foreground">Total</span>
            <span className="tabular-nums text-foreground">
              {usedLabel} / {contextLabel}
            </span>
          </div>
          <p className="text-[10.5px] text-muted-foreground">
            Auto-compacts above {formatTokens(budget.compactionThreshold)} tokens
            {estimate.truncatedItemIds.length > 0
              ? ` · ${estimate.truncatedItemIds.length} article${estimate.truncatedItemIds.length === 1 ? "" : "s"} truncated`
              : ""}
          </p>
        </div>

        <div className="space-y-1 border-t border-border pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={compactDisabled}
            onClick={() => {
              onOpenChange(false);
              onCompactNow();
            }}
            className="w-full gap-1.5"
          >
            {compacting ? (
              <>
                <Loader2 size={13} className="animate-spin" aria-hidden />
                Compacting…
              </>
            ) : (
              <>
                <Minimize2 size={13} aria-hidden />
                Compact now
              </>
            )}
          </Button>
          {!compacting && !isBusy && !isEditing && !canCompact && (
            <p className="text-center text-[10.5px] text-muted-foreground">
              {waitingForApproval
                ? "Answer pending approvals to compact."
                : "Not enough earlier messages to compact."}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
