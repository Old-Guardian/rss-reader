"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { ArrowUp, FileText, Loader2, Paperclip, Square, X } from "lucide-react";
import type {
  CurrentArticleInfo,
  ArticleSearchResult,
  PresetCommandDTO,
} from "./types";
import { cn } from "@/lib/utils";
import { MentionMenu } from "./MentionMenu";
import { CommandMenu } from "./CommandMenu";
import { findMentions, mentionText, type MentionTarget } from "./mentions";
import { detectSlashCommand, filterPresetCommands } from "./commands";

export interface ComposerChip {
  key: string;
  title: string;
  kind: "pending" | "context";
  articleId: string | null;
  /** Set on pending chips, so a deleted mention can be brought back by undo. */
  article?: CurrentArticleInfo;
  originalDeleted?: boolean;
}

interface MentionState {
  start: number;
  caret: number;
  query: string;
}

interface CommandState {
  start: number;
  caret: number;
  query: string;
}

const MENTION_BOUNDARY_CHAR = /[A-Za-z0-9._-]/;
const MENTION_DEBOUNCE_MS = 200;

function detectMention(
  value: string,
  caret: number,
  suppressedIndices: Set<number>
): MentionState | null {
  if (caret < 0) return null;
  const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
  let at = -1;
  for (let i = caret - 1; i >= lineStart; i--) {
    if (value[i] === "@") {
      at = i;
      break;
    }
  }
  if (at === -1 || suppressedIndices.has(at)) return null;
  if (at > 0 && MENTION_BOUNDARY_CHAR.test(value[at - 1])) return null;
  return { start: at, caret, query: value.slice(at + 1, caret) };
}

function sameMention(a: MentionState | null, b: MentionState | null): boolean {
  if (!a || !b) return a === b;
  return a.start === b.start && a.caret === b.caret && a.query === b.query;
}

function sameCommand(a: CommandState | null, b: CommandState | null): boolean {
  if (!a || !b) return a === b;
  return a.start === b.start && a.caret === b.caret && a.query === b.query;
}

/** Shared by the textarea and its styled copy, which must wrap identically. */
const INPUT_TEXT =
  "whitespace-pre-wrap break-words px-1 py-0.5 text-[13px] leading-relaxed [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

function renderMentions(
  text: string,
  mentions: Array<{ start: number; end: number }>
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let pos = 0;
  for (const { start, end } of mentions) {
    nodes.push(text.slice(pos, start));
    nodes.push(
      <span
        key={start}
        data-mention
        className="text-blue-600 underline underline-offset-2 dark:text-blue-400"
      >
        {text.slice(start, end)}
      </span>
    );
    pos = end;
  }
  nodes.push(text.slice(pos));
  return nodes;
}

export function Composer({
  value,
  onValueChange,
  chips,
  onRemoveChip,
  onRestoreChip,
  toolbar,
  editing,
  onCancelEdit,
  attachedArticleIds,
  currentArticle,
  onAttachArticle,
  presetCommands,
  presetCommandsLoaded,
  onSubmit,
  onStop,
  isBusy,
  stopping,
  onMenuOpenChange,
}: {
  value: string;
  onValueChange: (value: string) => void;
  chips: ComposerChip[];
  onRemoveChip: (key: string) => void;
  onRestoreChip: (key: string, article?: CurrentArticleInfo) => void;
  /** Shown between the chips and the input. */
  toolbar?: ReactNode;
  editing: boolean;
  onCancelEdit: () => void;
  attachedArticleIds: Set<string>;
  currentArticle: CurrentArticleInfo | null;
  onAttachArticle: (article: CurrentArticleInfo) => void;
  presetCommands: PresetCommandDTO[];
  presetCommandsLoaded: boolean;
  onSubmit: (text: string) => void;
  onStop: () => void | Promise<void>;
  isBusy: boolean;
  stopping: boolean;
  onMenuOpenChange: (open: boolean) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const listboxId = useId().replace(/:/g, "");

  const [mention, setMention] = useState<MentionState | null>(null);
  const [results, setResults] = useState<ArticleSearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [command, setCommand] = useState<CommandState | null>(null);
  const [commandActiveIndex, setCommandActiveIndex] = useState(0);
  // Articles referred to as "@Title" in this composer, by chip key. Chips that
  // were never mentioned (such as the followed article) are independent of the
  // text; for mentioned ones, deleting the text removes the chip.
  const [mentioned, setMentioned] = useState<Map<string, MentionTarget>>(
    () => new Map()
  );

  const suppressedIndicesRef = useRef<Set<number>>(new Set());
  const prevValueRef = useRef(value);
  const pendingCaretRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  // A query that matched nothing: typing on cannot match either, so the text is
  // not a mention and Enter must send again.
  const noMatchRef = useRef<{ start: number; query: string } | null>(null);
  const mentionRef = useRef<MentionState | null>(null);
  const commandRef = useRef<CommandState | null>(null);

  const applyMention = useCallback((next: MentionState | null) => {
    if (sameMention(mentionRef.current, next)) return;
    mentionRef.current = next;
    setMention(next);
  }, []);

  const applyCommand = useCallback((next: CommandState | null) => {
    if (sameCommand(commandRef.current, next)) return;
    commandRef.current = next;
    setCommand(next);
    setCommandActiveIndex(0);
  }, []);

  const commandMatches = useMemo(() => {
    if (!command || !presetCommandsLoaded) return [];
    return filterPresetCommands(presetCommands, command.query);
  }, [command, presetCommands, presetCommandsLoaded]);
  const slashCandidateOpen =
    command !== null && presetCommandsLoaded && commandMatches.length > 0;
  // Both menus can never be open together; the trigger closer to the caret wins.
  const commandMenuOpen =
    slashCandidateOpen &&
    (mention === null ||
      (command !== null && command.start > mention.start));
  const mentionMenuOpen = mention !== null && !commandMenuOpen;
  const menuOpen = mentionMenuOpen || commandMenuOpen;

  // Synchronize state when commands load/shift while both triggers are present.
  useEffect(() => {
    if (!slashCandidateOpen || !mention) return;
    if (command && command.start > mention.start) applyMention(null);
    else applyCommand(null);
  }, [slashCandidateOpen, mention, command, applyMention, applyCommand]);

  // Suppress only the mention that was inserted/dismissed; later `@` presses
  // open a fresh menu. Edits over the `@` itself clear the suppression.
  const applyValueDiff = useCallback((prev: string, next: string) => {
    const suppressed = suppressedIndicesRef.current;
    if (suppressed.size === 0 || prev === next) return;
    let start = 0;
    const minLen = Math.min(prev.length, next.length);
    while (start < minLen && prev[start] === next[start]) start++;
    let oldEnd = prev.length;
    let newEnd = next.length;
    while (
      oldEnd > start &&
      newEnd > start &&
      prev[oldEnd - 1] === next[newEnd - 1]
    ) {
      oldEnd--;
      newEnd--;
    }
    const delta = newEnd - oldEnd;
    const nextSuppressed = new Set<number>();
    for (const idx of suppressed) {
      if (idx < start) nextSuppressed.add(idx);
      else if (idx >= oldEnd) nextSuppressed.add(idx + delta);
      // indices inside the replaced range are dropped
    }
    suppressedIndicesRef.current = nextSuppressed;
  }, []);

  // Parent-driven value changes (loading an edit, cancel, clearing after send)
  // must update suppression and close any open menu.
  useEffect(() => {
    const prev = prevValueRef.current;
    if (prev === value) return;
    // Mentions and commands in loaded text (an edited message, a restored
    // draft) are done.
    suppressedIndicesRef.current = new Set(
      [...value.matchAll(/[@/]/g)].map((m) => m.index)
    );
    noMatchRef.current = null;
    prevValueRef.current = value;
    const loaded = new Set(findMentions(value, chips).map((m) => m.key));
    setMentioned(
      new Map(chips.filter((c) => loaded.has(c.key)).map((c) => [c.key, c]))
    );
    applyMention(null);
    applyCommand(null);
    setResults([]);
    setLoading(false);
  }, [value, chips, applyMention, applyCommand]);

  useLayoutEffect(() => {
    onMenuOpenChange(menuOpen);
  }, [menuOpen, onMenuOpenChange]);

  useEffect(
    () => () => {
      onMenuOpenChange(false);
    },
    [onMenuOpenChange]
  );

  // Starting an edit moves to the composer, with the caret after the text.
  useEffect(() => {
    applyMention(null);
    applyCommand(null);
    const el = textareaRef.current;
    if (!editing || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing, applyMention, applyCommand]);

  // Restore caret after a programmatic mention insertion.
  useEffect(() => {
    const caret = pendingCaretRef.current;
    if (caret === null) return;
    pendingCaretRef.current = null;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(caret, caret);
  }, [value]);

  const mentionQuery = mentionMenuOpen && mention ? mention.query : null;
  const mentionStart = mentionMenuOpen && mention ? mention.start : null;

  // Debounced article search for the active @query, ignoring stale responses.
  useEffect(() => {
    if (mentionQuery === null || mentionStart === null) {
      requestSeqRef.current += 1;
      setResults([]);
      setLoading(false);
      setActiveIndex(0);
      return;
    }

    const seq = ++requestSeqRef.current;
    setResults([]);
    setLoading(true);
    setActiveIndex(0);

    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: mentionQuery });
        if (currentArticle?.id) {
          params.set("currentArticleId", currentArticle.id);
        }
        const res = await fetch(`/api/articles/search?${params.toString()}`);
        const json = await res.json().catch(() => null);
        if (seq !== requestSeqRef.current) return;
        if (res.ok && Array.isArray(json?.data)) {
          setResults(json.data as ArticleSearchResult[]);
          if (json.data.length === 0) {
            noMatchRef.current = { start: mentionStart, query: mentionQuery };
          }
        } else {
          setResults([]);
        }
      } catch {
        if (seq === requestSeqRef.current) setResults([]);
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    }, MENTION_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [mentionQuery, mentionStart, currentArticle?.id]);

  const updateMenus = useCallback(
    (nextValue: string, caret: number, collapsed: boolean) => {
      const nextMention = detectMention(
        nextValue,
        caret,
        suppressedIndicesRef.current
      );
      const nextCommand = collapsed
        ? detectSlashCommand(nextValue, caret, suppressedIndicesRef.current)
        : null;
      const matches =
        nextCommand && presetCommandsLoaded
          ? filterPresetCommands(presetCommands, nextCommand.query)
          : [];
      const slashValid = Boolean(
        nextCommand && presetCommandsLoaded && matches.length > 0
      );

      let activeMention = nextMention;
      let activeCommand: CommandState | null = null;
      if (slashValid && nextCommand) {
        if (!nextMention || nextCommand.start > nextMention.start) {
          activeMention = null;
          activeCommand = nextCommand;
        }
      } else if (nextMention) {
        activeCommand = null;
      } else {
        activeCommand = nextCommand;
      }

      const noMatch = noMatchRef.current;
      const hopeless =
        activeMention !== null &&
        noMatch !== null &&
        activeMention.start === noMatch.start &&
        activeMention.query.length > noMatch.query.length &&
        activeMention.query.startsWith(noMatch.query);
      applyMention(hopeless ? null : activeMention);
      applyCommand(activeCommand);
    },
    [presetCommands, presetCommandsLoaded, applyMention, applyCommand]
  );

  // Mentions whose article is attached, by this message or an earlier one.
  const liveMentions = useMemo(() => {
    const live = [...mentioned.values()].filter(
      (t) =>
        chips.some((c) => c.key === t.key) ||
        (t.articleId !== null && attachedArticleIds.has(t.articleId))
    );
    return findMentions(value, live, mentionStart);
  }, [value, mentioned, chips, attachedArticleIds, mentionStart]);

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const next = e.target.value;
    const prev = prevValueRef.current;
    const caret = e.target.selectionStart ?? next.length;
    applyValueDiff(prev, next);
    prevValueRef.current = next;
    onValueChange(next);

    // Keep the chips in step with the mentions in the text.
    // On equal titles, prefer the article that is attached.
    const hasChip = (key: string) => chips.some((c) => c.key === key);
    const targets = [...mentioned.values()].sort(
      (a, b) => Number(hasChip(b.key)) - Number(hasChip(a.key))
    );
    const before = new Set(
      findMentions(prev, targets, mentionRef.current?.start ?? null).map((m) => m.key)
    );
    // Undo and paste bring a mention back whole; one typed by hand is a search.
    const typing =
      next.length - prev.length <= 1
        ? detectMention(next, caret, suppressedIndicesRef.current)
        : null;
    const after = findMentions(next, targets, typing?.start ?? null);
    const afterKeys = new Set(after.map((m) => m.key));
    for (const key of before) {
      if (!afterKeys.has(key) && hasChip(key)) onRemoveChip(key);
    }
    for (const { key, start } of after) {
      suppressedIndicesRef.current.add(start);
      if (!before.has(key) && !hasChip(key)) {
        onRestoreChip(key, mentioned.get(key)?.article);
      }
    }

    updateMenus(
      next,
      caret,
      e.target.selectionStart === e.target.selectionEnd
    );
  };

  const handleSelect = (e: SyntheticEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    updateMenus(
      el.value,
      el.selectionStart ?? 0,
      el.selectionStart === el.selectionEnd
    );
  };

  const selectResult = useCallback(
    (result: ArticleSearchResult) => {
      if (!mention) return;
      const inserted = `${mentionText(result.title)} `;
      const article: CurrentArticleInfo = {
        id: result.id,
        title: result.title,
        url: result.url || null,
        sourceName: result.sourceName,
        estimatedTokens: result.estimatedTokens,
      };
      const key =
        chips.find((c) => c.articleId === result.id)?.key ?? `article:${result.id}`;
      const nextValue =
        value.slice(0, mention.start) +
        inserted +
        value.slice(mention.caret);
      const nextCaret = mention.start + inserted.length;

      suppressedIndicesRef.current.add(mention.start);
      prevValueRef.current = nextValue;
      pendingCaretRef.current = nextCaret;
      onValueChange(nextValue);
      setMentioned((prev) => {
        // One entry per article, whichever chip it had before.
        const others = [...prev].filter(([, t]) => t.articleId !== result.id);
        return new Map(others).set(key, {
          key,
          title: result.title,
          articleId: result.id,
          article,
        });
      });
      onAttachArticle(article);
      applyMention(null);
      setResults([]);
      setLoading(false);
    },
    [
      mention,
      value,
      chips,
      onValueChange,
      onAttachArticle,
      applyMention,
    ]
  );

  const selectCommand = useCallback(
    (selected: PresetCommandDTO) => {
      if (!command) return;
      const suffix = value.slice(command.caret);
      const needsSpace = suffix.length > 0 && !/^\s/.test(suffix);
      const inserted = `${selected.prompt}${needsSpace ? " " : ""}`;
      const nextValue =
        value.slice(0, command.start) + inserted + suffix;
      const nextCaret = command.start + inserted.length;

      applyValueDiff(value, nextValue);
      for (let i = 0; i < inserted.length; i++) {
        if (inserted[i] === "@" || inserted[i] === "/") {
          suppressedIndicesRef.current.add(command.start + i);
        }
      }
      prevValueRef.current = nextValue;
      pendingCaretRef.current = nextCaret;
      onValueChange(nextValue);
      applyCommand(null);
      applyMention(null);
    },
    [
      command,
      value,
      applyValueDiff,
      onValueChange,
      applyCommand,
      applyMention,
    ]
  );

  const dismissMention = useCallback(() => {
    if (!mention) return;
    suppressedIndicesRef.current.add(mention.start);
    applyMention(null);
    setResults([]);
    setLoading(false);
  }, [mention, applyMention]);

  const dismissCommand = useCallback(() => {
    if (!command) return;
    suppressedIndicesRef.current.add(command.start);
    applyCommand(null);
  }, [command, applyCommand]);

  const shownCommandIndex =
    commandMenuOpen && commandMatches.length > 0
      ? Math.min(commandActiveIndex, commandMatches.length - 1)
      : 0;
  const activeResult = mentionMenuOpen && mention ? results[activeIndex] : undefined;
  const activeCommand =
    commandMenuOpen && commandMatches.length > 0
      ? commandMatches[shownCommandIndex]
      : undefined;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // While an IME is composing, its keys (including Enter/Esc/arrows) belong
    // to the IME, not to the menu or send.
    if (e.nativeEvent.isComposing) return;

    // With nothing to pick, only Escape belongs to the menu.
    const menuHasKeys = loading || results.length > 0;
    if (mentionMenuOpen && mention) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dismissMention();
        return;
      }
      if (menuHasKeys && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        e.stopPropagation();
        if (results.length > 0) {
          setActiveIndex((prev) =>
            e.key === "ArrowDown"
              ? (prev + 1) % results.length
              : (prev - 1 + results.length) % results.length
          );
        }
        return;
      }
      if (menuHasKeys && !e.shiftKey && (e.key === "Enter" || e.key === "Tab")) {
        e.preventDefault();
        e.stopPropagation();
        const selected = results[activeIndex];
        if (selected) selectResult(selected);
        return;
      }
    }

    if (commandMenuOpen && command) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dismissCommand();
        return;
      }
      if (commandMatches.length > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        e.stopPropagation();
        setCommandActiveIndex((prev) =>
          e.key === "ArrowDown"
            ? (prev + 1) % commandMatches.length
            : (prev - 1 + commandMatches.length) % commandMatches.length
        );
        return;
      }
      if (
        commandMatches.length > 0 &&
        !e.shiftKey &&
        (e.key === "Enter" || e.key === "Tab")
      ) {
        e.preventDefault();
        e.stopPropagation();
        if (activeCommand) selectCommand(activeCommand);
        return;
      }
    }

    // Delete a mention as one unit: select it and let the key remove it.
    if (e.key === "Backspace" || e.key === "Delete") {
      const el = e.currentTarget;
      const caret = el.selectionStart;
      if (caret === el.selectionEnd) {
        const hit = liveMentions.find((m) =>
          e.key === "Backspace" ? m.end === caret : m.start === caret
        );
        if (hit) el.setSelectionRange(hit.start, hit.end);
      }
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      onSubmit(value);
    }
  };

  const highlight = liveMentions.length > 0;
  const syncMirrorScroll = () => {
    if (mirrorRef.current && textareaRef.current) {
      mirrorRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  };
  useLayoutEffect(syncMirrorScroll, [value, highlight]);

  return (
    <>
      {editing && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/10 px-2.5 py-1.5 text-xs">
          <span className="font-medium text-foreground">Editing message</span>
          <button
            type="button"
            onClick={onCancelEdit}
            disabled={isBusy}
            className="rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10 disabled:opacity-40"
          >
            Cancel
          </button>
        </div>
      )}

      {chips.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {chips.map((chip) => (
            <span
              key={chip.key}
              className={
                chip.kind === "context"
                  ? "inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-[11px] text-foreground"
                  : "inline-flex max-w-full items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] text-foreground"
              }
              title={chip.title}
            >
              {chip.kind === "context" ? (
                <FileText
                  size={11}
                  className="shrink-0 text-muted-foreground"
                  aria-hidden
                />
              ) : (
                <Paperclip
                  size={11}
                  className="shrink-0 text-primary"
                  aria-hidden
                />
              )}
              <span className="truncate">{chip.title}</span>
              {chip.originalDeleted && (
                <span className="shrink-0 rounded bg-amber-500/15 px-1 text-[10px] text-amber-700 dark:text-amber-400">
                  Original deleted
                </span>
              )}
              <button
                type="button"
                aria-label={`Remove ${chip.title}`}
                onClick={() => onRemoveChip(chip.key)}
                className="ml-0.5 rounded hover:bg-primary/20"
              >
                <X size={11} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}

      {toolbar}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(value);
        }}
        className="relative flex items-end gap-2 rounded-xl border border-input bg-muted/40 p-2 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30"
      >
        {mentionMenuOpen && mention && (
          <MentionMenu
            listboxId={listboxId}
            results={results}
            loading={loading}
            activeIndex={activeIndex}
            attachedArticleIds={attachedArticleIds}
            onHover={setActiveIndex}
            onSelect={selectResult}
          />
        )}
        {commandMenuOpen && (
          <CommandMenu
            listboxId={listboxId}
            commands={commandMatches}
            activeIndex={shownCommandIndex}
            onHover={setCommandActiveIndex}
            onSelect={selectCommand}
          />
        )}
        <div className="relative min-w-0 flex-1">
          {/* A textarea cannot style part of its text: while it has mentions,
              its own text is transparent and this copy behind it is shown. */}
          {highlight && (
            <div
              ref={mirrorRef}
              aria-hidden
              className={cn(
                INPUT_TEXT,
                "pointer-events-none absolute inset-0 overflow-hidden text-foreground"
              )}
            >
              {renderMentions(value, liveMentions)}
              {/* Keep the height of a trailing empty line. */}
              {"\u200b"}
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={value}
            onChange={handleChange}
            onSelect={handleSelect}
            onBlur={() => {
              if (mentionMenuOpen) dismissMention();
              if (commandMenuOpen) dismissCommand();
              else applyCommand(null);
            }}
            onKeyDown={handleKeyDown}
            onScroll={syncMirrorScroll}
            rows={2}
            placeholder={
              editing
                ? "Update your message… use @ for articles or / for commands"
                : "Ask a follow-up… use @ for articles or / for commands"
            }
            aria-label={editing ? "Edit message" : "Message assistant"}
            role="combobox"
            aria-expanded={menuOpen}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-activedescendant={
              activeCommand
                ? `${listboxId}-option-${shownCommandIndex}`
                : activeResult
                  ? `${listboxId}-option-${activeIndex}`
                  : undefined
            }
            readOnly={stopping}
            className={cn(
              INPUT_TEXT,
              "relative block max-h-36 min-h-[44px] w-full resize-none overflow-y-auto bg-transparent outline-none placeholder:text-muted-foreground",
              highlight
                ? "text-transparent caret-foreground selection:bg-primary/30 selection:text-transparent"
                : "text-foreground"
            )}
          />
        </div>
        {isBusy ? (
          <button
            type="button"
            onClick={() => void onStop()}
            disabled={stopping}
            aria-label="Stop generation"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-destructive text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {stopping ? (
              <Loader2 size={14} className="animate-spin" aria-hidden />
            ) : (
              <Square size={12} fill="currentColor" aria-hidden />
            )}
          </button>
        ) : (
          <button
            type="submit"
            disabled={!value.trim()}
            aria-label={editing ? "Save edited message" : "Send message"}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand text-brand-foreground transition-colors hover:bg-brand/90 disabled:opacity-40"
          >
            <ArrowUp size={15} aria-hidden />
          </button>
        )}
      </form>
    </>
  );
}
