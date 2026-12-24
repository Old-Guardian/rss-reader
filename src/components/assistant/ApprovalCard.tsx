"use client";

import {
  AlertTriangle,
  Bell,
  Bookmark,
  Check,
  Globe,
  Loader2,
  Rss,
  Tag,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ConversationApprovalDTO } from "./types";

interface PreviewArticle {
  id: string;
  title: string;
  source?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const ALLOWABLE_TOOLS = new Set([
  "tag_articles",
  "bookmark_articles",
  "mark_articles_read",
]);

function toolLabel(toolName: string): { label: string; Icon: typeof Wrench } {
  switch (toolName) {
    case "tag_articles":
      return { label: "Tag articles", Icon: Tag };
    case "bookmark_articles":
      return { label: "Bookmark articles", Icon: Bookmark };
    case "mark_articles_read":
      return { label: "Mark articles read", Icon: Bookmark };
    case "subscribe_feed":
      return { label: "Subscribe to feed", Icon: Rss };
    case "create_alert_rule":
      return { label: "Create alert rule", Icon: Bell };
    case "fetch_url":
      return { label: "Fetch URL", Icon: Globe };
    default:
      return { label: toolName, Icon: Wrench };
  }
}

function ArticleList({ articles }: { articles: PreviewArticle[] }) {
  if (articles.length === 0) return null;
  const shown = articles.slice(0, 3);
  const rest = articles.slice(3);
  const renderItem = (a: PreviewArticle, idx: number) => (
    <li key={`${a.id}-${idx}`} className="break-words leading-snug text-foreground/90">
      {a.title}
      {a.source ? (
        <span className="ml-1 text-[10px] text-muted-foreground">· {a.source}</span>
      ) : null}
    </li>
  );
  return (
    <div className="space-y-1">
      <ul className="space-y-0.5">{shown.map(renderItem)}</ul>
      {rest.length > 0 && (
        <details>
          <summary className="cursor-pointer text-[11px] font-medium text-primary hover:underline">
            Show all {articles.length} articles
          </summary>
          <ul className="mt-1 space-y-0.5">{rest.map(renderItem)}</ul>
        </details>
      )}
    </div>
  );
}

function PreviewBody({ approval }: { approval: ConversationApprovalDTO }) {
  const preview = asRecord(approval.preview);
  if (!preview) return null;
  const type = typeof preview.type === "string" ? preview.type : approval.toolName;

  if (
    type === "tag_articles" ||
    type === "bookmark_articles" ||
    type === "mark_articles_read"
  ) {
    const articles = Array.isArray(preview.articles)
      ? preview.articles
          .map((a) => asRecord(a))
          .filter((a): a is Record<string, unknown> =>
            Boolean(a && typeof a.id === "string")
          )
          .map((a) => ({
            id: a.id as string,
            title: typeof a.title === "string" ? a.title : "Untitled",
            source: typeof a.source === "string" ? a.source : null,
          }))
      : [];
    if (type === "tag_articles") {
      const operation = preview.operation === "remove" ? "Remove" : "Add";
      const tagName = typeof preview.tagName === "string" ? preview.tagName : "";
      const tagIsNew = preview.tagIsNew === true;
      return (
        <div className="space-y-1.5">
          <p className="break-words text-foreground/90">
            {operation} tag{" "}
            <span className="font-medium text-foreground">{tagName}</span>
            {tagIsNew && (
              <span className="ml-1.5 inline-flex rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                New tag
              </span>
            )}
          </p>
          <ArticleList articles={articles} />
        </div>
      );
    }
    if (type === "bookmark_articles") {
      const bookmarked = preview.bookmarked === true;
      return (
        <div className="space-y-1.5">
          <p className="text-foreground/90">
            {bookmarked ? "Bookmark" : "Remove bookmark from"} {articles.length}{" "}
            {articles.length === 1 ? "article" : "articles"}
          </p>
          <ArticleList articles={articles} />
        </div>
      );
    }
    const read = preview.read === true;
    return (
      <div className="space-y-1.5">
        <p className="text-foreground/90">
          Mark {articles.length}{" "}
          {articles.length === 1 ? "article" : "articles"} as{" "}
          {read ? "read" : "unread"}
        </p>
        <ArticleList articles={articles} />
      </div>
    );
  }

  if (type === "subscribe_feed") {
    const url = typeof preview.url === "string" ? preview.url : "";
    const categories = Array.isArray(preview.categories)
      ? preview.categories
          .map((c) => asRecord(c))
          .filter((c): c is Record<string, unknown> =>
            Boolean(c && typeof c.name === "string")
          )
          .map((c) => c.name as string)
      : [];
    return (
      <div className="space-y-1.5">
        <p className="break-all whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-foreground">
          {url}
        </p>
        <p className="break-words text-[11px] text-muted-foreground">
          Category:{" "}
          <span className="text-foreground/90">
            {categories.length > 0 ? categories.join(", ") : "None"}
          </span>
        </p>
        <p className="break-words rounded bg-muted/70 px-2 py-1 text-[10.5px] leading-snug text-muted-foreground">
          This address is not contacted until you approve.
        </p>
      </div>
    );
  }

  if (type === "create_alert_rule") {
    const name = typeof preview.name === "string" ? preview.name : "";
    const keywords = Array.isArray(preview.keywords)
      ? preview.keywords.filter((k): k is string => typeof k === "string")
      : [];
    return (
      <div className="space-y-1.5">
        <p className="break-words font-medium text-foreground">{name}</p>
        <div className="flex flex-wrap gap-1">
          {keywords.map((kw, idx) => (
            <span
              key={`${kw}-${idx}`}
              className="max-w-full break-words rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-foreground/90"
            >
              {kw}
            </span>
          ))}
        </div>
        <p className="text-[10.5px] text-muted-foreground">
          Notifications only — no automatic actions.
        </p>
      </div>
    );
  }

  if (type === "fetch_url") {
    const url = typeof preview.url === "string" ? preview.url : "";
    return (
      <div className="space-y-1.5">
        <p className="break-all whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-foreground">
          {url}
        </p>
      </div>
    );
  }

  return null;
}

function StatusBadge({ status }: { status: ConversationApprovalDTO["status"] }) {
  if (status === "pending") {
    return (
      <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
        Needs approval
      </span>
    );
  }
  if (status === "executing") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
        <Loader2 size={10} className="animate-spin" aria-hidden />
        Running…
      </span>
    );
  }
  if (status === "done") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
        <Check size={10} aria-hidden />
        Done
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
        <AlertTriangle size={10} aria-hidden />
        Failed
      </span>
    );
  }
  if (status === "rejected") {
    return (
      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
        Rejected
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
      <AlertTriangle size={10} aria-hidden />
      Outcome unknown
    </span>
  );
}

export function ApprovalCard({
  toolName,
  approval,
  preparing,
  disabled,
  answering,
  onAnswer,
}: {
  toolName: string;
  approval?: ConversationApprovalDTO;
  preparing?: boolean;
  disabled: boolean;
  answering: boolean;
  onAnswer: (decision: "approve" | "reject" | "allow") => void;
}) {
  const { label, Icon } = toolLabel(toolName);

  if (preparing || !approval) {
    return (
      <div className="rounded-lg border border-border bg-card/80 p-2.5 text-xs">
        <div className="flex items-center gap-1.5">
          <Loader2 size={12} className="shrink-0 animate-spin text-primary" aria-hidden />
          <span className="min-w-0 break-words font-medium text-foreground">
            {label}
          </span>
          <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
            Preparing…
          </span>
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          Preparing approval request…
        </p>
      </div>
    );
  }

  const status =
    approval.status === "pending" && answering
      ? "executing"
      : approval.status;
  const isPending = approval.status === "pending";
  const showButtons = isPending;
  const canAllow = ALLOWABLE_TOOLS.has(toolName);

  return (
    <div
      className={cn(
        "space-y-2 rounded-lg border bg-card/80 p-2.5 text-xs",
        isPending ? "border-amber-500/40" : "border-border"
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon size={12} className="shrink-0 text-primary/80" aria-hidden />
          <span className="min-w-0 break-words font-medium text-foreground">
            {label}
          </span>
        </div>
        <StatusBadge status={status} />
      </div>

      <PreviewBody approval={approval} />

      {approval.error &&
        (approval.status === "failed" || approval.status === "unknown") && (
          <p className="break-words text-[11px] leading-snug text-destructive">
            {approval.status === "unknown"
              ? "The outcome is unknown. Check whether it took effect before trying again."
              : approval.error}
          </p>
        )}

      {showButtons && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          <Button
            type="button"
            size="xs"
            onClick={() => onAnswer("approve")}
            disabled={disabled || answering}
          >
            Approve
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onAnswer("reject")}
            disabled={disabled || answering}
          >
            Reject
          </Button>
          {canAllow && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-auto whitespace-normal py-1 text-left leading-tight"
              onClick={() => onAnswer("allow")}
              disabled={disabled || answering}
            >
              Allow for this conversation
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
