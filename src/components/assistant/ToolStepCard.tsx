"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Bell,
  BookOpen,
  Bookmark,
  ChevronRight,
  FolderOpen,
  Highlighter,
  Loader2,
  Rss,
  Search,
  Tag,
  Wrench,
} from "lucide-react";
import { useAssistant } from "./AssistantProvider";
import { ApprovalCard } from "./ApprovalCard";
import type { ConversationApprovalDTO } from "./types";

export interface ToolPartView {
  toolCallId: string;
  toolName: string;
  state: string;
  input: unknown;
  output: unknown;
  errorText?: string;
}

export function extractToolPartView(part: unknown): ToolPartView | null {
  if (!part || typeof part !== "object") return null;
  const p = part as Record<string, unknown>;
  if (typeof p.type !== "string" || typeof p.toolCallId !== "string") {
    return null;
  }

  let toolName: string | null = null;
  if (p.type === "dynamic-tool" && typeof p.toolName === "string") {
    toolName = p.toolName;
  } else if (p.type.startsWith("tool-") && p.type.length > 5) {
    toolName = p.type.slice(5);
  }

  if (!toolName) return null;

  return {
    toolCallId: p.toolCallId,
    toolName,
    state: typeof p.state === "string" ? p.state : "input-available",
    input: p.input,
    output: p.output,
    errorText: typeof p.errorText === "string" ? p.errorText : undefined,
  };
}

function getToolMeta(toolName: string): {
  label: string;
  Icon: typeof Wrench;
} {
  switch (toolName) {
    case "search_articles":
      return { label: "Search articles", Icon: Search };
    case "read_article":
      return { label: "Read article", Icon: BookOpen };
    case "list_feeds":
      return { label: "List feeds", Icon: Rss };
    case "list_categories":
      return { label: "List categories", Icon: FolderOpen };
    case "list_tags":
      return { label: "List tags", Icon: Tag };
    case "list_highlights":
      return { label: "List highlights", Icon: Highlighter };
    case "fetch_url":
      return { label: "Fetch URL", Icon: Wrench };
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
    default:
      return { label: toolName, Icon: Wrench };
  }
}

function summarizeInput(toolName: string, input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const rec = input as Record<string, unknown>;
  if (toolName === "search_articles") {
    const bits: string[] = [];
    if (Array.isArray(rec.keywords) && rec.keywords.length > 0) {
      bits.push(rec.keywords.map(String).join(" "));
    }
    if (typeof rec.scope === "string" && rec.scope !== "all") {
      bits.push(rec.scope);
    }
    if (typeof rec.readStatus === "string" && rec.readStatus !== "all") {
      bits.push(rec.readStatus);
    }
    if (rec.bookmarked === true) bits.push("bookmarked");
    if (typeof rec.page === "number" && rec.page > 1) {
      bits.push(`p.${rec.page}`);
    }
    return bits.join(" · ");
  }
  if (toolName === "read_article") {
    const bits: string[] = [];
    if (typeof rec.offset === "number" && rec.offset > 0) {
      bits.push(`offset ${rec.offset}`);
    }
    return bits.join(" · ");
  }
  if (toolName === "list_highlights") {
    const bits: string[] = [];
    if (typeof rec.query === "string" && rec.query) bits.push(`"${rec.query}"`);
    if (typeof rec.page === "number" && rec.page > 1) bits.push(`p.${rec.page}`);
    return bits.join(" · ");
  }
  return "";
}

function summarizeOutputBadge(
  toolName: string,
  state: string,
  output: unknown,
  errorText?: string
): { text: string; isError: boolean } {
  if (state === "input-streaming" || state === "input-available") {
    return { text: "Running…", isError: false };
  }
  if (state === "output-error") {
    return { text: errorText || "Failed", isError: true };
  }
  if (state === "output-denied") {
    return { text: "Denied", isError: true };
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return { text: "Done", isError: false };
  }
  const rec = output as Record<string, unknown>;
  if (typeof rec.error === "string") {
    return { text: "Error", isError: true };
  }
  if (toolName === "search_articles") {
    const total = typeof rec.total === "number" ? rec.total : 0;
    const count = Array.isArray(rec.articles) ? rec.articles.length : 0;
    return {
      text: total > count ? `${count} of ${total}` : `${total} found`,
      isError: false,
    };
  }
  if (toolName === "read_article") {
    const title = typeof rec.title === "string" ? rec.title : "";
    const shortTitle = title.length > 28 ? `${title.slice(0, 27)}…` : title;
    const more = rec.hasMore ? " (more)" : "";
    const scraped = rec.contentSource === "scraped_live" ? " · fetched" : "";
    return {
      text: shortTitle ? `${shortTitle}${more}${scraped}` : `Read${more}`,
      isError: false,
    };
  }
  if (toolName === "fetch_url") {
    const url = typeof rec.url === "string" ? rec.url : "";
    const host = (() => {
      try {
        return new URL(url).host;
      } catch {
        return url;
      }
    })();
    const feeds =
      Array.isArray(rec.feedUrls) && rec.feedUrls.length > 0
        ? ` · ${rec.feedUrls.length} feed${rec.feedUrls.length === 1 ? "" : "s"}`
        : "";
    const more = rec.hasMore === true ? " · more" : "";
    return { text: `${host || "Fetched"}${feeds}${more}`, isError: false };
  }
  if (toolName === "list_feeds" && Array.isArray(rec.feeds)) {
    return { text: `${rec.feeds.length} feeds`, isError: false };
  }
  if (toolName === "list_categories" && Array.isArray(rec.categories)) {
    return { text: `${rec.categories.length} categories`, isError: false };
  }
  if (toolName === "list_tags" && Array.isArray(rec.tags)) {
    return { text: `${rec.tags.length} tags`, isError: false };
  }
  if (toolName === "list_highlights") {
    const total = typeof rec.total === "number" ? rec.total : 0;
    return { text: `${total} highlights`, isError: false };
  }
  return { text: "Done", isError: false };
}

/** Open an in-app article link from the assistant. */
export function useOpenInAppArticle(): (href: string) => void {
  const router = useRouter();
  const { setOpen } = useAssistant();
  return useCallback(
    (href: string) => {
      // On small screens the assistant is a drawer that would cover the article.
      if (!window.matchMedia("(min-width: 768px)").matches) setOpen(false);

      const url = new URL(href, window.location.origin);
      const articleId = url.searchParams.get("articleId");
      if (
        articleId &&
        url.pathname === "/feeds" &&
        window.location.pathname === "/feeds" &&
        new URLSearchParams(window.location.search).get("articleId") === articleId
      ) {
        // Same URL: a push would not reopen an article the user has left.
        window.dispatchEvent(
          new CustomEvent("feed:open-article", { detail: { articleId } })
        );
        return;
      }
      router.push(href);
    },
    [router, setOpen]
  );
}

export function ToolStepCard({
  view,
  approval,
  onAnswer,
  disabled,
  answering,
}: {
  view: ToolPartView;
  approval?: ConversationApprovalDTO;
  onAnswer?: (
    approval: ConversationApprovalDTO,
    decision: "approve" | "reject" | "allow"
  ) => void;
  disabled?: boolean;
  answering?: boolean;
}) {
  const openInAppArticle = useOpenInAppArticle();
  const { label, Icon } = getToolMeta(view.toolName);
  const inputSummary = summarizeInput(view.toolName, view.input);
  const isRunning =
    view.state === "input-streaming" || view.state === "input-available";
  const badge = summarizeOutputBadge(
    view.toolName,
    view.state,
    view.output,
    view.errorText
  );

  const preparing = !approval && view.state === "approval-requested";
  // An approved fetch has a result worth reading: show it like any other step.
  const fetched = view.toolName === "fetch_url" && approval?.status === "done";
  const showApprovalCard =
    (Boolean(approval && !approval.auto) && !fetched) || preparing;
  if (showApprovalCard) {
    return (
      <ApprovalCard
        toolName={view.toolName}
        approval={approval?.auto ? undefined : approval}
        preparing={preparing}
        disabled={Boolean(disabled)}
        answering={Boolean(answering)}
        onAnswer={(decision) => {
          if (approval) onAnswer?.(approval, decision);
        }}
      />
    );
  }

  const outputRec =
    view.output && typeof view.output === "object" && !Array.isArray(view.output)
      ? (view.output as Record<string, unknown>)
      : null;
  const outputError =
    view.state === "output-error"
      ? view.errorText || "Tool execution failed."
      : typeof outputRec?.error === "string"
        ? outputRec.error
        : null;

  return (
    <details className="group rounded-lg border border-border bg-muted/25 text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 text-muted-foreground hover:text-foreground">
        <ChevronRight
          size={11}
          className="shrink-0 transition-transform group-open:rotate-90"
          aria-hidden
        />
        {isRunning ? (
          <Loader2
            size={11}
            className="shrink-0 animate-spin text-primary"
            aria-hidden
          />
        ) : badge.isError ? (
          <AlertTriangle
            size={11}
            className="shrink-0 text-destructive"
            aria-hidden
          />
        ) : (
          <Icon size={11} className="shrink-0 text-primary/80" aria-hidden />
        )}
        <span className="shrink-0 font-medium text-foreground/85">{label}</span>
        {inputSummary && (
          <span className="min-w-0 truncate text-[11px] text-muted-foreground">
            {inputSummary}
          </span>
        )}
        <span
          className={
            badge.isError
              ? "ml-auto shrink-0 rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive"
              : "ml-auto max-w-[45%] shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
          }
        >
          {badge.text}
        </span>
      </summary>

      <div className="space-y-1.5 border-t border-border px-2.5 py-2 text-[11px] text-muted-foreground">
        {outputError && (
          <p className="text-destructive">{outputError}</p>
        )}

        {!outputError &&
          view.toolName === "search_articles" &&
          Array.isArray(outputRec?.articles) && (
            <ul className="space-y-1">
              {outputRec.articles.length === 0 ? (
                <li>No matching articles.</li>
              ) : (
                outputRec.articles.slice(0, 20).map((raw, idx) => {
                  if (!raw || typeof raw !== "object") return null;
                  const a = raw as Record<string, unknown>;
                  const id = typeof a.id === "string" ? a.id : String(idx);
                  const title =
                    typeof a.title === "string" ? a.title : "Untitled";
                  const source =
                    typeof a.source === "string" ? a.source : "";
                  const href =
                    typeof a.id === "string" ? `/feeds?articleId=${a.id}` : null;
                  return (
                    <li key={id} className="flex items-baseline gap-1.5">
                      {href ? (
                        <a
                          href={href}
                          onClick={(e) => {
                            e.preventDefault();
                            openInAppArticle(href);
                          }}
                          className="min-w-0 truncate font-medium text-primary hover:underline"
                        >
                          {title}
                        </a>
                      ) : (
                        <span className="min-w-0 truncate text-foreground">
                          {title}
                        </span>
                      )}
                      {source && (
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {source}
                        </span>
                      )}
                      {a.isSaved === true && (
                        <span className="shrink-0 rounded bg-muted px-1 text-[9.5px]">
                          Saved
                        </span>
                      )}
                    </li>
                  );
                })
              )}
              {outputRec.hasMore === true && (
                <li className="text-[10px] text-muted-foreground">
                  Page {String(outputRec.page ?? 1)} of{" "}
                  {String(outputRec.totalPages ?? "?")}
                </li>
              )}
            </ul>
          )}

        {!outputError && view.toolName === "read_article" && outputRec && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {typeof outputRec.articleId === "string" ? (
                <a
                  href={`/feeds?articleId=${outputRec.articleId}`}
                  onClick={(e) => {
                    e.preventDefault();
                    openInAppArticle(`/feeds?articleId=${outputRec.articleId}`);
                  }}
                  className="font-medium text-primary hover:underline"
                >
                  {typeof outputRec.title === "string"
                    ? outputRec.title
                    : "Open article"}
                </a>
              ) : (
                <span className="font-medium text-foreground">
                  {String(outputRec.title ?? "")}
                </span>
              )}
              {typeof outputRec.totalChars === "number" && (
                <span className="text-[10px]">
                  chars {String(outputRec.offset ?? 0)}–
                  {String(
                    (typeof outputRec.offset === "number"
                      ? outputRec.offset
                      : 0) +
                      (typeof outputRec.returnedChars === "number"
                        ? outputRec.returnedChars
                        : 0)
                  )}{" "}
                  / {outputRec.totalChars}
                  {outputRec.hasMore === true
                    ? ` (next offset ${String(outputRec.nextOffset ?? "")})`
                    : ""}
                </span>
              )}
              {outputRec.contentSource === "scraped_live" && (
                <span className="rounded bg-muted px-1 text-[9.5px]">
                  Fetched live (not saved)
                </span>
              )}
            </div>
            {(typeof outputRec.excerpt === "string" ||
              typeof outputRec.content === "string") && (
              <p className="line-clamp-3 whitespace-pre-wrap text-[10.5px] leading-relaxed text-muted-foreground">
                {typeof outputRec.excerpt === "string"
                  ? outputRec.excerpt
                  : String(outputRec.content)
                      .replace(/<\/?article_content[^>]*>/gi, "")
                      .trim()
                      .slice(0, 400)}
              </p>
            )}
          </div>
        )}

        {!outputError && view.toolName === "fetch_url" && outputRec && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {typeof outputRec.title === "string" && outputRec.title && (
                <span className="min-w-0 break-words font-medium text-foreground">
                  {outputRec.title}
                </span>
              )}
              {typeof outputRec.totalChars === "number" && (
                <span className="text-[10px]">
                  chars {String(outputRec.offset ?? 0)}–
                  {String(
                    (typeof outputRec.offset === "number"
                      ? outputRec.offset
                      : 0) +
                      (typeof outputRec.returnedChars === "number"
                        ? outputRec.returnedChars
                        : 0)
                  )}{" "}
                  / {outputRec.totalChars}
                  {outputRec.hasMore === true
                    ? ` (next offset ${String(outputRec.nextOffset ?? "")})`
                    : ""}
                </span>
              )}
            </div>
            {typeof outputRec.url === "string" && (
              <p className="break-all whitespace-pre-wrap font-mono text-[10px] text-muted-foreground">
                {outputRec.url}
              </p>
            )}
            {Array.isArray(outputRec.feedUrls) && outputRec.feedUrls.length > 0 && (
              <ul className="space-y-0.5">
                {outputRec.feedUrls.map((raw, idx) => (
                  <li
                    key={idx}
                    className="break-all whitespace-pre-wrap text-[10px] text-primary"
                  >
                    {String(raw)}
                  </li>
                ))}
              </ul>
            )}
            {(typeof outputRec.excerpt === "string" ||
              typeof outputRec.content === "string") && (
              <p className="line-clamp-3 whitespace-pre-wrap text-[10.5px] leading-relaxed text-muted-foreground">
                {typeof outputRec.excerpt === "string"
                  ? outputRec.excerpt
                  : String(outputRec.content)
                      .replace(/<\/?fetched_content[^>]*>/gi, "")
                      .trim()
                      .slice(0, 400)}
              </p>
            )}
          </div>
        )}

        {!outputError &&
          view.toolName === "list_feeds" &&
          Array.isArray(outputRec?.feeds) && (
            <ul className="space-y-0.5">
              {outputRec.feeds.slice(0, 30).map((raw, idx) => {
                if (!raw || typeof raw !== "object") return null;
                const f = raw as Record<string, unknown>;
                return (
                  <li key={String(f.id ?? idx)} className="truncate">
                    <span className="text-foreground/85">
                      {String(f.title ?? "")}
                    </span>
                    <span className="ml-1.5 text-[10px]">
                      {String(f.unreadCount ?? 0)} unread /{" "}
                      {String(f.articleCount ?? 0)} total
                    </span>
                  </li>
                );
              })}
              {outputRec.feeds.length > 30 && (
                <li className="text-[10px]">
                  +{outputRec.feeds.length - 30} more
                </li>
              )}
            </ul>
          )}

        {!outputError &&
          view.toolName === "list_categories" &&
          Array.isArray(outputRec?.categories) && (
            <p className="leading-relaxed">
              {outputRec.categories.length === 0
                ? "No categories."
                : outputRec.categories
                    .map((raw) =>
                      raw && typeof raw === "object"
                        ? String((raw as Record<string, unknown>).name ?? "")
                        : ""
                    )
                    .filter(Boolean)
                    .join(", ")}
            </p>
          )}

        {!outputError &&
          view.toolName === "list_tags" &&
          Array.isArray(outputRec?.tags) && (
            <p className="leading-relaxed">
              {outputRec.tags.length === 0
                ? "No tags."
                : outputRec.tags
                    .map((raw) =>
                      raw && typeof raw === "object"
                        ? `#${String((raw as Record<string, unknown>).name ?? "")}`
                        : ""
                    )
                    .filter(Boolean)
                    .join(", ")}
            </p>
          )}

        {!outputError &&
          view.toolName === "list_highlights" &&
          Array.isArray(outputRec?.highlights) && (
            <ul className="space-y-1">
              {outputRec.highlights.length === 0 ? (
                <li>No highlights found.</li>
              ) : (
                outputRec.highlights.slice(0, 20).map((raw, idx) => {
                  if (!raw || typeof raw !== "object") return null;
                  const h = raw as Record<string, unknown>;
                  const href =
                    typeof h.articleId === "string"
                      ? `/feeds?articleId=${h.articleId}`
                      : null;
                  return (
                    <li key={String(h.id ?? idx)} className="space-y-0.5">
                      <p className="line-clamp-2 italic text-foreground/85">
                        “{String(h.text ?? "")}”
                      </p>
                      {href && (
                        <a
                          href={href}
                          onClick={(e) => {
                            e.preventDefault();
                            openInAppArticle(href);
                          }}
                          className="text-[10px] text-primary hover:underline"
                        >
                          {typeof h.articleTitle === "string"
                            ? h.articleTitle
                            : "Open article"}
                        </a>
                      )}
                    </li>
                  );
                })
              )}
            </ul>
          )}

        {!outputError &&
          ![
            "search_articles",
            "read_article",
            "fetch_url",
            "list_feeds",
            "list_categories",
            "list_tags",
            "list_highlights",
          ].includes(view.toolName) &&
          view.output !== undefined && (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted p-1.5 text-[10px]">
              {typeof view.output === "string"
                ? view.output
                : JSON.stringify(view.output, null, 2)}
            </pre>
          )}
      </div>
    </details>
  );
}
