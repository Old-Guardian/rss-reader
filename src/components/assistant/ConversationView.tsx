"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import {
  AlertTriangle,
  ArrowUp,
  ChevronRight,
  FileText,
  Loader2,
  Paperclip,
  Square,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  ALL_EFFORTS,
  availableEfforts,
  effortLabel,
  resolveEffort,
  type EffortLevel,
} from "@/lib/ai/effort";
import { useAssistant } from "./AssistantProvider";
import { renderMarkdown } from "./markdown";
import {
  PRESET_PROMPTS,
  type AssistantMessageMetadata,
  type ChatModelDTO,
  type ChatModelsData,
  type ContextItemDTO,
  type ConversationDetailDTO,
  type ConversationMessageDTO,
} from "./types";

const STOP_RETRY_ATTEMPTS = 6;
const STOP_RETRY_DELAY_MS = 200;

type AssistantUIMessage = UIMessage<AssistantMessageMetadata>;

function dtoToUIMessage(m: ConversationMessageDTO): AssistantUIMessage {
  const parts: AssistantUIMessage["parts"] = [];
  if (Array.isArray(m.parts)) {
    for (const p of m.parts) {
      if (p.type === "text" && typeof p.text === "string") {
        parts.push({ type: "text", text: p.text });
      } else if (p.type === "reasoning" && typeof p.text === "string") {
        parts.push({ type: "reasoning", text: p.text });
      }
    }
  }

  return {
    id: m.id,
    role: m.role,
    parts,
    metadata: {
      modelId: m.modelId,
      modelLabel: m.modelLabel,
      effort: m.effort,
      omittedTurns: m.omittedTurns,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      reasoningTokens: m.reasoningTokens,
      status: m.status,
      error: m.error,
    },
  };
}

export function ConversationView({
  conversationId,
  isNew,
}: {
  conversationId: string;
  isNew: boolean;
}) {
  const {
    currentArticle,
    pendingAttachments,
    attachPending,
    removePending,
    clearPending,
    markConversationCreated,
  } = useAssistant();

  const [input, setInput] = useState("");
  const [contextItems, setContextItems] = useState<ContextItemDTO[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(!isNew);
  const [historyReady, setHistoryReady] = useState(isNew);
  const [dbStreaming, setDbStreaming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [chatModels, setChatModels] = useState<ChatModelsData | null>(null);
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [selectedEffort, setSelectedEffort] = useState<EffortLevel | null>(null);
  const selectionInitializedRef = useRef(false);
  const startedAsNewRef = useRef(isNew);
  const initialAssistantRef = useRef<{
    modelId: string | null;
    effort: string | null;
  } | null>(null);

  const scrollEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Set per send: whether the server accepted it (started a reply).
  const sendAcceptedRef = useRef(false);
  const acceptSend = useCallback(() => {
    sendAcceptedRef.current = true;
    markConversationCreated();
    clearPending();
  }, [markConversationCreated, clearPending]);

  const transport = useMemo(
    () =>
      new DefaultChatTransport<AssistantUIMessage>({
        api: "/api/chat",
        fetch: async (url, init) => {
          const res = await fetch(url, init);
          if (res.ok) acceptSend();
          return res;
        },
        // Attachments and model choice travel in the per-send `body` option:
        // handleSend captures them before any re-render can change state.
        prepareSendMessagesRequest: ({ messages: outgoing, body }) => {
          const last = outgoing[outgoing.length - 1];
          const attachArticleIds = Array.isArray(body?.attachArticleIds)
            ? (body.attachArticleIds as unknown[]).filter(
                (id): id is string => typeof id === "string"
              )
            : [];
          const modelId =
            typeof body?.modelId === "string" && body.modelId ? body.modelId : null;
          const effort =
            typeof body?.effort === "string" && body.effort ? body.effort : null;
          return {
            body: {
              conversationId,
              message: {
                id: last.id,
                role: "user",
                parts: last.parts.filter(
                  (p): p is { type: "text"; text: string } => p.type === "text"
                ),
              },
              ...(attachArticleIds.length > 0 ? { attachArticleIds } : {}),
              ...(modelId ? { modelId } : {}),
              ...(effort ? { effort } : {}),
            },
          };
        },
      }),
    [conversationId, acceptSend]
  );

  const { messages, setMessages, sendMessage, status, stop, error, clearError } =
    useChat<AssistantUIMessage>({
      id: conversationId,
      transport,
      onFinish: () => {
        // Refresh metadata/context items from server once finished
        void loadConversation(false);
      },
      onError: (err) => {
        toast.error(err.message || "AI request failed");
      },
    });

  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const loadConversation = useCallback(
    async (showLoader: boolean) => {
      if (showLoader) setLoadingHistory(true);
      try {
        const res = await fetch(`/api/conversations/${conversationId}`);
        if (!res.ok) {
          if (res.status === 404 && !showLoader) return;
          return;
        }
        const json = await res.json();
        const conv = json.data as ConversationDetailDTO | undefined;
        if (!conv) return;

        setContextItems(conv.contextItems);
        setMessages(conv.messages.map(dtoToUIMessage));
        setDbStreaming(conv.messages.some((m) => m.status === "streaming"));
        if (showLoader) {
          const lastAssistant = [...conv.messages]
            .reverse()
            .find((m) => m.role === "assistant");
          initialAssistantRef.current = lastAssistant
            ? { modelId: lastAssistant.modelId, effort: lastAssistant.effort }
            : { modelId: null, effort: null };
        }
      } catch {
        /* keep previous state */
      } finally {
        if (showLoader) {
          setLoadingHistory(false);
          setHistoryReady(true);
        }
      }
    },
    [conversationId, setMessages]
  );

  // Initial load for existing conversations
  useEffect(() => {
    if (isNew) {
      setLoadingHistory(false);
      return;
    }
    void loadConversation(true);
    // Only run on mount of this conversationKey
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  // Load the selectable chat models and their defaults once per conversation view.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/ai/chat-models");
        if (!res.ok) return;
        const json = await res.json().catch(() => null);
        const data = json?.data as ChatModelsData | undefined;
        if (!cancelled && data) setChatModels(data);
      } catch {
        // Sending still works without an explicit model selection.
      } finally {
        if (!cancelled) setModelsLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const modelEntries = useMemo(
    () =>
      (chatModels?.providers ?? []).flatMap((provider) =>
        provider.models.map((model) => ({ provider, model }))
      ),
    [chatModels]
  );

  const modelById = useMemo(
    () => new Map(modelEntries.map(({ model }) => [model.id, model])),
    [modelEntries]
  );

  // Initialize the picker once both the conversation and model list are known.
  // Later refetches (polling, onFinish) must not overwrite the user's choice.
  useEffect(() => {
    if (selectionInitializedRef.current) return;
    if (!modelsLoaded || !historyReady) return;
    selectionInitializedRef.current = true;
    if (!chatModels || modelEntries.length === 0) return;

    const allModels = modelEntries.map(({ model }) => model);
    let nextModel: ChatModelDTO | null = null;
    let nextEffort: EffortLevel | null = null;

    if (!startedAsNewRef.current) {
      const lastAssistant = initialAssistantRef.current;
      const lastModelId = lastAssistant?.modelId ?? null;
      const storedModel = lastModelId
        ? allModels.find((m) => m.id === lastModelId) ?? null
        : null;
      if (storedModel) {
        nextModel = storedModel;
        nextEffort = resolveEffort(
          storedModel,
          lastAssistant?.effort ?? storedModel.defaultEffort
        );
      }
    }

    if (!nextModel) {
      const defaultModelId = chatModels.default?.modelId ?? null;
      const defaultModel = defaultModelId
        ? allModels.find((m) => m.id === defaultModelId) ?? null
        : null;
      if (defaultModel) {
        nextModel = defaultModel;
        nextEffort = resolveEffort(
          defaultModel,
          chatModels.default?.effort ?? defaultModel.defaultEffort
        );
      }
    }

    if (!nextModel) {
      nextModel = allModels[0];
      nextEffort = resolveEffort(nextModel, null);
    }

    setSelectedModelId(nextModel.id);
    setSelectedEffort(nextEffort);
  }, [modelsLoaded, historyReady, chatModels, modelEntries]);

  const selectedModel = selectedModelId
    ? modelById.get(selectedModelId) ?? null
    : null;
  const effortOptions = selectedModel ? availableEfforts(selectedModel) : [];

  const handleModelChange = useCallback(
    (nextModelId: string) => {
      const nextModel = modelById.get(nextModelId);
      if (!nextModel) return;
      setSelectedModelId(nextModel.id);
      // Keep the current effort when supported; otherwise use the new default.
      setSelectedEffort(resolveEffort(nextModel, selectedEffort));
    },
    [modelById, selectedEffort]
  );

  // Poll every 3 seconds when a message is still streaming on the server
  useEffect(() => {
    if (!dbStreaming || status === "streaming" || status === "submitted") return;
    const timer = setInterval(() => {
      void loadConversation(false);
    }, 3000);
    return () => clearInterval(timer);
  }, [dbStreaming, status, loadConversation]);

  // Scroll to bottom when messages change
  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, status]);

  const isBusy =
    status === "submitted" || status === "streaming" || dbStreaming;

  const isArticleAttached = useMemo(() => {
    if (!currentArticle) return true;
    return (
      contextItems.some((c) => c.articleId === currentArticle.id) ||
      pendingAttachments.some((a) => a.id === currentArticle.id)
    );
  }, [currentArticle, contextItems, pendingAttachments]);

  const handleSend = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || isBusy) return;

      clearError();
      setInput("");

      const attachArticleIds = pendingAttachments.map((a) => a.id);
      const messageId = crypto.randomUUID?.() ?? `msg-${Date.now()}`;
      sendAcceptedRef.current = false;

      try {
        await sendMessage(
          { id: messageId, role: "user", parts: [{ type: "text", text: trimmed }] },
          {
            body: {
              ...(attachArticleIds.length > 0 ? { attachArticleIds } : {}),
              ...(selectedModelId ? { modelId: selectedModelId } : {}),
              ...(selectedEffort ? { effort: selectedEffort } : {}),
            },
          }
        );
        // A rejected send saved nothing: give the text back (the attachments
        // are still pending) so it can be sent again, e.g. with another model.
        if (!sendAcceptedRef.current) {
          setMessages((prev) => prev.filter((m) => m.id !== messageId));
          setInput((current) => current || trimmed);
          return;
        }
        // After sending completes (or starts), sync contextItems if attachments were sent
        if (attachArticleIds.length > 0) {
          void loadConversation(false);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to send message");
      }
    },
    [
      isBusy,
      clearError,
      pendingAttachments,
      sendMessage,
      setMessages,
      loadConversation,
      selectedModelId,
      selectedEffort,
    ]
  );

  const handleStop = useCallback(async () => {
    if (stopping) return;
    setStopping(true);
    // A stop request can arrive before the server registers the generation.
    // Retry briefly while the local stream is still submitting/streaming.
    const isLocalStreaming = () =>
      statusRef.current === "submitted" || statusRef.current === "streaming";
    const attempts = isLocalStreaming() ? STOP_RETRY_ATTEMPTS : 1;
    try {
      let failure: string | null = null;
      let pendingError: string | null = null;
      for (let attempt = 0; attempt < attempts; attempt++) {
        let retryable = false;
        try {
          const res = await fetch(`/api/conversations/${conversationId}/stop`, {
            method: "POST",
          });
          const json = await res.json().catch(() => null);
          const message =
            (json && typeof json.error === "string" && json.error) ||
            "Couldn't stop generation";
          if (!res.ok) {
            // A new conversation may not exist until /api/chat resolves the
            // model; keep retrying while the local stream is still pending.
            if (res.status === 404 && isLocalStreaming()) {
              retryable = true;
              pendingError = message;
            } else {
              failure = message;
              break;
            }
          } else if (json?.data?.stopped) {
            // The turn was saved even if its response never reached us.
            if (isLocalStreaming()) acceptSend();
            break;
          } else {
            pendingError = null;
            retryable = true;
          }
        } catch (err) {
          failure =
            err instanceof Error && err.message
              ? err.message
              : "Couldn't stop generation";
          break;
        }
        if (!retryable || !isLocalStreaming() || attempt === attempts - 1) {
          if (retryable && isLocalStreaming()) {
            failure = pendingError ?? "Couldn't stop generation";
          }
          break;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, STOP_RETRY_DELAY_MS)
        );
      }
      if (failure) toast.error(failure);
      stop();
      await loadConversation(false);
    } finally {
      setStopping(false);
    }
  }, [stopping, conversationId, stop, loadConversation, acceptSend]);

  // Escape stops a running generation when focus is inside the assistant panel,
  // without blurring fields, closing the mobile sheet, or closing the article.
  useEffect(() => {
    if (!isBusy) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const panel = document.querySelector("[data-assistant-panel]");
      if (!panel) return;
      const target = event.target instanceof Node ? event.target : null;
      const active = document.activeElement;
      const focusInside =
        (target !== null && panel.contains(target)) ||
        (active !== null && active !== document.body && panel.contains(active));
      if (!focusInside) return;
      event.preventDefault();
      event.stopPropagation();
      void handleStop();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isBusy, handleStop]);

  if (loadingHistory) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />
        Loading conversation…
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Context items bar */}
      {(contextItems.length > 0 || pendingAttachments.length > 0) && (
        <div className="flex flex-wrap gap-1.5 border-b border-border px-3 py-2">
          {contextItems.map((item) => (
            <span
              key={item.id}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-[11px] text-foreground"
              title={item.title}
            >
              <FileText size={11} className="shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">{item.title}</span>
              {item.articleId === null && (
                <span className="shrink-0 rounded bg-amber-500/15 px-1 text-[10px] text-amber-700 dark:text-amber-400">
                  Original deleted
                </span>
              )}
            </span>
          ))}
          {pendingAttachments.map((item) => (
            <span
              key={item.id}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] text-foreground"
              title={item.title}
            >
              <Paperclip size={11} className="shrink-0 text-primary" aria-hidden />
              <span className="truncate">{item.title}</span>
              <button
                type="button"
                aria-label={`Remove ${item.title}`}
                onClick={() => removePending(item.id)}
                className="ml-0.5 rounded hover:bg-primary/20"
              >
                <X size={11} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Message list */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 px-2 text-center">
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">
                Ask anything about your reading
              </p>
              <p className="text-xs text-muted-foreground">
                {pendingAttachments.length > 0
                  ? `${pendingAttachments.length} article attached to this conversation.`
                  : "Start a conversation or attach an article below."}
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {PRESET_PROMPTS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => void handleSend(preset.q)}
                  className="rounded-lg border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {messages.map((msg) => {
              const model = msg.metadata?.modelId
                ? modelById.get(msg.metadata.modelId) ?? null
                : null;
              return (
                <MessageBubble
                  key={msg.id}
                  message={msg}
                  reasoningStyle={model?.reasoningStyle ?? null}
                />
              );
            })}
            {(status === "submitted" || (dbStreaming && status === "ready")) && (
              <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground" role="status">
                <Loader2 size={13} className="animate-spin text-primary" aria-hidden />
                Generating…
              </div>
            )}
            {error && (
              <div className="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{error.message}</span>
              </div>
            )}
            <div ref={scrollEndRef} />
          </div>
        )}
      </div>

      {/* Input area */}
      <div className="border-t border-border bg-background p-3">
        {currentArticle && !isArticleAttached && (
          <button
            type="button"
            onClick={() => attachPending(currentArticle)}
            className="mb-2 flex w-full items-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/30 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
          >
            <Paperclip size={12} className="shrink-0 text-primary" aria-hidden />
            <span className="truncate">Attach “{currentArticle.title}”</span>
          </button>
        )}

        {selectedModel && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Model"
              value={selectedModel.id}
              onChange={(e) => handleModelChange(e.target.value)}
              className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-[11px] text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
            >
              {(chatModels?.providers ?? [])
                .filter((p) => p.models.length > 0)
                .map((p) => (
                  <optgroup key={p.id} label={p.name}>
                    {p.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.displayName || m.modelId}
                      </option>
                    ))}
                  </optgroup>
                ))}
            </select>
            {effortOptions.length > 0 && (
              <select
                aria-label="Reasoning effort"
                value={selectedEffort ?? ""}
                onChange={(e) =>
                  setSelectedEffort(e.target.value as EffortLevel)
                }
                className="h-7 w-auto max-w-full shrink-0 rounded-md border border-input bg-background px-2 text-[11px] text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
              >
                {effortOptions.map((eff) => (
                  <option key={eff} value={eff}>
                    {effortLabel(eff, selectedModel.reasoningStyle)}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend(input);
          }}
          className="flex items-end gap-2 rounded-xl border border-input bg-muted/40 p-2 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30"
        >
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // Enter while an IME is composing confirms the candidate.
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend(input);
              }
            }}
            rows={2}
            placeholder="Ask a follow-up… (Enter to send, Shift+Enter for newline)"
            aria-label="Message assistant"
            readOnly={stopping}
            className="max-h-36 min-h-[44px] flex-1 resize-none bg-transparent px-1 py-0.5 text-[13px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
          />
          {isBusy ? (
            <button
              type="button"
              onClick={() => void handleStop()}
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
              disabled={!input.trim()}
              aria-label="Send message"
              className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand text-brand-foreground transition-colors hover:bg-brand/90 disabled:opacity-40"
            >
              <ArrowUp size={15} aria-hidden />
            </button>
          )}
        </form>
      </div>
    </div>
  );
}

function MessageBubble({
  message,
  reasoningStyle,
}: {
  message: AssistantUIMessage;
  reasoningStyle: string | null;
}) {
  const meta = message.metadata;

  if (message.role === "user") {
    const text = message.parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-primary px-3.5 py-2 text-[13px] leading-relaxed text-primary-foreground">
          {text}
        </div>
      </div>
    );
  }

  const reasoningText = message.parts
    .filter((p) => p.type === "reasoning")
    .map((p) => ("text" in p && typeof p.text === "string" ? p.text : ""))
    .join("");
  const answerText = message.parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("");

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

      {answerText && (
        <div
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

      {meta?.status === "stopped" && (
        <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          Stopped
        </span>
      )}

      {meta?.status === "error" && (
        <div className="flex items-start gap-1.5 rounded-md bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
          <span>{meta.error || "Generation failed"}</span>
        </div>
      )}

      {meta?.status === "streaming" && !answerText && !reasoningText && (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 size={12} className="animate-spin text-primary" aria-hidden />
          Generating…
        </div>
      )}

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
    </div>
  );
}
