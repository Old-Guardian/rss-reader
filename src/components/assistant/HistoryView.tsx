"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { isToday, subDays } from "date-fns";
import { Check, Loader2, MessageSquare, Pencil, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { cn } from "@/lib/utils";
import { useAssistant } from "./AssistantProvider";
import type { ConversationSummaryDTO } from "./types";

function groupByDate(items: ConversationSummaryDTO[]) {
  const sevenDaysAgo = subDays(new Date(), 7);
  const today: ConversationSummaryDTO[] = [];
  const week: ConversationSummaryDTO[] = [];
  const earlier: ConversationSummaryDTO[] = [];

  for (const item of items) {
    const d = new Date(item.lastMessageAt);
    if (isToday(d)) today.push(item);
    else if (d >= sevenDaysAgo) week.push(item);
    else earlier.push(item);
  }

  return [
    { label: "Today", items: today },
    { label: "Last 7 days", items: week },
    { label: "Earlier", items: earlier },
  ].filter((g) => g.items.length > 0);
}

export function HistoryView() {
  const {
    currentArticle,
    activeConversationId,
    openConversation,
    startNewConversation,
  } = useAssistant();

  const [items, setItems] = useState<ConversationSummaryDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [onlyCurrentArticle, setOnlyCurrentArticle] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [deleting, setDeleting] = useState<ConversationSummaryDTO | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = currentArticle?.id
        ? `?articleId=${encodeURIComponent(currentArticle.id)}`
        : "";
      const res = await fetch(`/api/conversations${qs}`);
      const json = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(json.data)) {
        setItems(json.data);
      }
    } catch {
      toast.error("Couldn't load conversations");
    } finally {
      setLoading(false);
    }
  }, [currentArticle?.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    if (!onlyCurrentArticle || !currentArticle) return items;
    return items.filter((i) => i.referencesArticle);
  }, [items, onlyCurrentArticle, currentArticle]);

  const groups = useMemo(() => groupByDate(filtered), [filtered]);

  async function saveRename(id: string) {
    const trimmed = titleDraft.trim();
    if (!trimmed) return;
    try {
      const res = await fetch(`/api/conversations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: trimmed }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error || "Couldn't rename conversation");
        return;
      }
      setItems((prev) =>
        prev.map((i) => (i.id === id ? { ...i, title: trimmed } : i))
      );
      setEditingId(null);
    } catch {
      toast.error("Couldn't rename conversation");
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      const res = await fetch(`/api/conversations/${deleting.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        toast.error("Couldn't delete conversation");
        return;
      }
      setItems((prev) => prev.filter((i) => i.id !== deleting.id));
      if (deleting.id === activeConversationId) {
        startNewConversation(false);
      }
      setDeleting(null);
    } catch {
      toast.error("Couldn't delete conversation");
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {currentArticle && (
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs">
          <span className="truncate text-muted-foreground">
            Current article only
          </span>
          <Switch
            checked={onlyCurrentArticle}
            onCheckedChange={(v) => setOnlyCurrentArticle(Boolean(v))}
          />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
        {loading ? (
          <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />
            Loading history…
          </div>
        ) : groups.length === 0 ? (
          <p className="px-3 py-10 text-center text-xs text-muted-foreground">
            {onlyCurrentArticle
              ? "No conversations reference this article yet."
              : "No conversations yet."}
          </p>
        ) : (
          <div className="space-y-4">
            {groups.map((group) => (
              <div key={group.label} className="space-y-1">
                <h4 className="px-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {group.label}
                </h4>
                <ul className="space-y-0.5">
                  {group.items.map((item) => {
                    const isActive = item.id === activeConversationId;
                    const isEditing = editingId === item.id;
                    return (
                      <li
                        key={item.id}
                        className={cn(
                          "group flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] transition-colors",
                          isActive
                            ? "bg-primary/10 text-foreground"
                            : "text-foreground/85 hover:bg-muted"
                        )}
                      >
                        {isEditing ? (
                          <form
                            className="flex flex-1 items-center gap-1"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void saveRename(item.id);
                            }}
                          >
                            <Input
                              autoFocus
                              value={titleDraft}
                              onChange={(e) => setTitleDraft(e.target.value)}
                              className="h-7 text-xs"
                              maxLength={120}
                            />
                            <button
                              type="submit"
                              aria-label="Save title"
                              className="rounded p-1 text-primary hover:bg-primary/10"
                            >
                              <Check size={13} aria-hidden />
                            </button>
                            <button
                              type="button"
                              aria-label="Cancel rename"
                              onClick={() => setEditingId(null)}
                              className="rounded p-1 text-muted-foreground hover:bg-muted"
                            >
                              <X size={13} aria-hidden />
                            </button>
                          </form>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => openConversation(item.id)}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              <MessageSquare
                                size={13}
                                className={cn(
                                  "shrink-0",
                                  isActive ? "text-primary" : "text-muted-foreground"
                                )}
                                aria-hidden
                              />
                              <span className="truncate">
                                {item.title || "Untitled conversation"}
                              </span>
                            </button>
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                              <button
                                type="button"
                                aria-label="Rename conversation"
                                onClick={() => {
                                  setEditingId(item.id);
                                  setTitleDraft(item.title || "");
                                }}
                                className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                              >
                                <Pencil size={12} aria-hidden />
                              </button>
                              <button
                                type="button"
                                aria-label="Delete conversation"
                                onClick={() => setDeleting(item)}
                                className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                              >
                                <Trash2 size={12} aria-hidden />
                              </button>
                            </div>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(deleting)}
        title="Delete conversation"
        description={
          deleting
            ? `Delete "${deleting.title || "Untitled conversation"}"? This cannot be undone.`
            : ""
        }
        confirmLabel="Delete"
        variant="danger"
        loading={deleteBusy}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
