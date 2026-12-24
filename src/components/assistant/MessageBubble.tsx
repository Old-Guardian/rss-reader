"use client";

import { useCallback, type MouseEvent } from "react";
import {
  AlertTriangle,
  ChevronRight,
  FileText,
  Loader2,
  Pencil,
  RefreshCw,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  ALL_EFFORTS,
  effortLabel,
  type EffortLevel,
} from "@/lib/ai/effort";
import { renderMarkdown } from "./markdown";
import {
  ToolStepCard,
  extractToolPartView,
  useOpenInAppArticle,
} from "./ToolStepCard";
import type {
  AssistantUIMessage,
  ContextItemDTO,
  ConversationApprovalDTO,
} from "./types";

function ContextItemBadge({
  item,
  truncated,
}: {
  item: ContextItemDTO;
  truncated: boolean;
}) {
  return (
    <span
      className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-[11px] text-foreground"
      title={item.title}
    >
      <FileText
        size={11}
        className="shrink-0 text-muted-foreground"
        aria-hidden
      />
      <span className="truncate">{item.title}</span>
      {item.articleId === null && (
        <span className="shrink-0 rounded bg-amber-500/15 px-1 text-[10px] text-amber-700 dark:text-amber-400">
          Original deleted
        </span>
      )}
      {truncated && (
        <span
          className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground"
          title="Content was truncated to fit the model's context"
        >
          Truncated
        </span>
      )}
    </span>
  );
}

export function MessageBubble({
  message,
  reasoningStyle,
  contextItems,
  truncatedItemIds,
  disabled,
  onEdit,
  onRegenerate,
  onAnswerApproval,
  approvalDisabled,
  answeringApprovalId,
}: {
  message: AssistantUIMessage;
  reasoningStyle: string | null;
  contextItems?: ContextItemDTO[];
  truncatedItemIds?: Set<string>;
  disabled?: boolean;
  onEdit?: () => void;
  onRegenerate?: () => void;
  onAnswerApproval?: (
    approval: ConversationApprovalDTO,
    decision: "approve" | "reject" | "allow"
  ) => void;
  approvalDisabled?: boolean;
  answeringApprovalId?: string | null;
}) {
  const openInAppArticle = useOpenInAppArticle();
  const meta = message.metadata;

  const handleMarkdownClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest("a");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href) return;
      if (href.startsWith("/feeds?") || href === "/feeds") {
        e.preventDefault();
        openInAppArticle(href);
      }
    },
    [openInAppArticle]
  );

  if (message.role === "user") {
    const text = message.parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-primary px-3.5 py-2 text-[13px] leading-relaxed text-primary-foreground">
          {text}
        </div>
        {contextItems && contextItems.length > 0 && (
          <div className="flex max-w-[92%] flex-wrap justify-end gap-1">
            {contextItems.map((item) => (
              <ContextItemBadge
                key={item.id}
                item={item}
                truncated={Boolean(truncatedItemIds?.has(item.id))}
              />
            ))}
          </div>
        )}
        {onEdit && (
          <button
            type="button"
            onClick={onEdit}
            disabled={disabled}
            aria-label="Edit message"
            title="Edit message"
            className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            <Pencil size={11} aria-hidden />
            Edit
          </button>
        )}
      </div>
    );
  }

  const reasoningParts = message.parts
    .filter((p) => p.type === "reasoning")
    .map((p) => ("text" in p && typeof p.text === "string" ? p.text : ""))
    .filter((t) => t.length > 0);
  const reasoningText = reasoningParts.join("\n\n");

  const answerText = message.parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n\n");

  const toolViews = message.parts
    .map(extractToolPartView)
    .filter((v): v is NonNullable<typeof v> => v !== null);
  const approvalsByCallId = new Map<string, ConversationApprovalDTO>(
    (meta?.approvals ?? []).map((a) => [a.toolCallId, a])
  );

  const hasTokens =
    meta?.inputTokens != null ||
    meta?.outputTokens != null ||
    meta?.reasoningTokens != null;
  const effortText =
    meta?.effort && (ALL_EFFORTS as readonly string[]).includes(meta.effort)
      ? effortLabel(meta.effort as EffortLevel, reasoningStyle)
      : null;

  return (
    <div className="space-y-1.5">
      {meta?.omittedTurns && meta.omittedTurns > 0 ? (
        <p className="rounded-md bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-700 dark:text-amber-400">
          Earlier {meta.omittedTurns} {meta.omittedTurns === 1 ? "turn" : "turns"} omitted to fit context.
        </p>
      ) : null}

      {reasoningText && (
        <details className="group rounded-lg border border-border bg-muted/30 text-xs">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 font-medium text-muted-foreground hover:text-foreground">
            <ChevronRight
              size={12}
              className="transition-transform group-open:rotate-90"
              aria-hidden
            />
            Thought process
          </summary>
          <div className="whitespace-pre-wrap border-t border-border px-2.5 py-2 text-[12px] leading-relaxed text-muted-foreground">
            {reasoningText}
          </div>
        </details>
      )}

      {toolViews.length > 0 && (
        <div className="space-y-1">
          {toolViews.map((view) => (
            <ToolStepCard
              key={view.toolCallId}
              view={view}
              approval={approvalsByCallId.get(view.toolCallId)}
              onAnswer={onAnswerApproval}
              disabled={approvalDisabled}
              answering={answeringApprovalId === approvalsByCallId.get(view.toolCallId)?.id}
            />
          ))}
        </div>
      )}

      {answerText && (
        <div
          onClick={handleMarkdownClick}
          className="text-[13.5px] leading-relaxed text-foreground/90
            [&_h1]:mb-1.5 [&_h1]:mt-3 [&_h1]:text-sm [&_h1]:font-bold [&_h1]:text-foreground
            [&_h2]:mb-1.5 [&_h2]:mt-3 [&_h2]:text-sm [&_h2]:font-bold [&_h2]:text-foreground
            [&_h3]:mb-1 [&_h3]:mt-2 [&_h3]:text-[13px] [&_h3]:font-semibold [&_h3]:text-foreground
            [&_p]:mb-2 [&_ul]:mb-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:pl-5
            [&_li]:mb-0.5 [&_strong]:font-semibold [&_strong]:text-foreground
            [&_a]:text-primary [&_a]:underline [&_hr]:my-3 [&_hr]:border-border
            [&_pre]:mb-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-2.5 [&_pre]:text-xs
            [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs
            [&_blockquote]:border-l-2 [&_blockquote]:border-primary/40 [&_blockquote]:pl-3 [&_blockquote]:italic"
          dangerouslySetInnerHTML={{ __html: renderMarkdown(answerText) }}
        />
      )}

      {meta?.toolStepLimitReached && (
        <p className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-400">
          <AlertTriangle size={11} className="shrink-0" aria-hidden />
          Tool step limit reached
        </p>
      )}

      {meta?.budgetLimitReached && !meta?.toolStepLimitReached && (
        <p className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-400">
          <AlertTriangle size={11} className="shrink-0" aria-hidden />
          Context budget reached — stopped calling tools
        </p>
      )}

      {meta?.status === "stopped" && (
        <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          Stopped
        </span>
      )}

      {meta?.status === "awaiting_approval" && (
        <span className="inline-flex items-center rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
          Waiting for approval
        </span>
      )}

      {meta?.status === "error" && (
        <div className="flex items-start gap-1.5 rounded-md bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
          <span>{meta.error || "Generation failed"}</span>
        </div>
      )}

      {meta?.status === "streaming" &&
        !answerText &&
        !reasoningText &&
        toolViews.length === 0 && (
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 size={12} className="animate-spin text-primary" aria-hidden />
            Generating…
          </div>
        )}

      {(meta?.modelLabel || effortText || hasTokens || onRegenerate) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {(meta?.modelLabel || effortText || hasTokens) && (
            <p className="text-[10.5px] text-muted-foreground">
              {meta?.modelLabel}
              {effortText && (
                <span className={cn(meta?.modelLabel && "ml-1.5")}>{effortText}</span>
              )}
              {hasTokens && (
                <span className={cn((meta?.modelLabel || effortText) && "ml-1.5")}>
                  {meta?.inputTokens ?? "—"} in · {meta?.outputTokens ?? "—"} out
                  {meta?.reasoningTokens ? ` · ${meta.reasoningTokens} reasoning` : ""}
                </span>
              )}
            </p>
          )}
          {onRegenerate && (
            <button
              type="button"
              onClick={onRegenerate}
              disabled={disabled}
              aria-label="Regenerate reply"
              title="Regenerate reply"
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
            >
              <RefreshCw size={11} aria-hidden />
              Regenerate
            </button>
          )}
        </div>
      )}
    </div>
  );
}
