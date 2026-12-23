"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { AlertTriangle, Loader2, Paperclip } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  availableEfforts,
  effortLabel,
  resolveEffort,
  type EffortLevel,
} from "@/lib/ai/effort";
import { useAssistant } from "./AssistantProvider";
import { Composer, type ComposerChip } from "./Composer";
import { MessageBubble } from "./MessageBubble";
import {
  MAX_ATTACHED_ARTICLES,
  PRESET_PROMPTS,
  type AssistantUIMessage,
  type ChatModelDTO,
  type ChatModelsData,
  type ContextItemDTO,
  type ConversationDetailDTO,
  type ConversationMessageDTO,
  type CurrentArticleInfo,
} from "./types";

const STOP_RETRY_ATTEMPTS = 6;
const STOP_RETRY_DELAY_MS = 200;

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
      truncatedItemIds: m.truncatedItemIds ?? [],
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      reasoningTokens: m.reasoningTokens,
      status: m.status,
      error: m.error,
    },
  };
}

function getMessageText(message: AssistantUIMessage): string {
  return message.parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("");
}

function cloneMessages(messages: AssistantUIMessage[]): AssistantUIMessage[] {
  return messages.map((m) => ({
    ...m,
    parts: m.parts.map((p) => ({ ...p })) as AssistantUIMessage["parts"],
    metadata: m.metadata ? { ...m.metadata } : undefined,
  }));
}

type PendingConfirmAction =
  | { kind: "edit"; messageId: string; text: string }
  | { kind: "regenerate"; messageId: string };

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

  // Edit mode state: the message being edited, its source context items, which
  // of those are kept, and newly @-attached articles for the edited message.
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editSourceItems, setEditSourceItems] = useState<ContextItemDTO[]>([]);
  const [editKeptIds, setEditKeptIds] = useState<Set<string>>(() => new Set());
  const [editNewAttachments, setEditNewAttachments] = useState<
    CurrentArticleInfo[]
  >([]);
  const savedDraftRef = useRef<{ input: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(
    null
  );

  const scrollEndRef = useRef<HTMLDivElement>(null);
  const mentionMenuOpenRef = useRef(false);
  const handleMentionMenuOpenChange = useCallback((open: boolean) => {
    mentionMenuOpenRef.current = open;
  }, []);

  // Set per send/edit/regenerate: which request is in flight and whether the
  // server accepted it (started a reply).
  const sendAcceptedRef = useRef(false);
  const requestKindRef = useRef<"send" | "edit" | "regenerate">("send");

  const finishEdit = useCallback(() => {
    const saved = savedDraftRef.current;
    savedDraftRef.current = null;
    setEditingMessageId(null);
    setEditSourceItems([]);
    setEditKeptIds(new Set());
    setEditNewAttachments([]);
    if (saved) setInput(saved.input);
  }, []);

  // Items are saved with the message, before the reply starts: show them while
  // it streams. Messages are left alone, useChat owns them until it finishes.
  const refreshContextItems = useCallback(async () => {
    try {
      const res = await fetch(`/api/conversations/${conversationId}`);
      if (!res.ok) return;
      const json = await res.json();
      if (json?.data) setContextItems(json.data.contextItems);
    } catch {
      /* loadConversation runs once the reply finishes */
    }
  }, [conversationId]);

  const acceptSend = useCallback(() => {
    sendAcceptedRef.current = true;
    void refreshContextItems();
    const kind = requestKindRef.current;
    if (kind === "send") {
      markConversationCreated();
      clearPending();
    } else if (kind === "edit") {
      // Restore the draft that was set aside when editing started.
      finishEdit();
    }
  }, [markConversationCreated, clearPending, finishEdit, refreshContextItems]);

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
        // handlers capture them before any re-render can change state.
        prepareSendMessagesRequest: ({ messages: outgoing, body, messageId }) => {
          const action =
            typeof body?.action === "string" ? body.action : "send";
          const modelId =
            typeof body?.modelId === "string" && body.modelId
              ? body.modelId
              : null;
          const effort =
            typeof body?.effort === "string" && body.effort ? body.effort : null;
          const attachArticleIds = Array.isArray(body?.attachArticleIds)
            ? (body.attachArticleIds as unknown[]).filter(
                (id): id is string => typeof id === "string"
              )
            : [];

          if (action === "edit") {
            const targetId =
              typeof body?.messageId === "string" && body.messageId
                ? body.messageId
                : messageId;
            const keepContextItemIds = Array.isArray(body?.keepContextItemIds)
              ? (body.keepContextItemIds as unknown[]).filter(
                  (id): id is string => typeof id === "string"
                )
              : [];
            const last = outgoing[outgoing.length - 1];
            return {
              body: {
                conversationId,
                action: "edit",
                messageId: targetId,
                message: {
                  id: last.id,
                  role: "user",
                  parts: last.parts.filter(
                    (p): p is { type: "text"; text: string } =>
                      p.type === "text"
                  ),
                },
                keepContextItemIds,
                ...(attachArticleIds.length > 0 ? { attachArticleIds } : {}),
                ...(modelId ? { modelId } : {}),
                ...(effort ? { effort } : {}),
              },
            };
          }

          if (action === "regenerate") {
            const targetId =
              typeof body?.messageId === "string" && body.messageId
                ? body.messageId
                : messageId;
            return {
              body: {
                conversationId,
                action: "regenerate",
                messageId: targetId,
                ...(modelId ? { modelId } : {}),
                ...(effort ? { effort } : {}),
              },
            };
          }

          const last = outgoing[outgoing.length - 1];
          return {
            body: {
              conversationId,
              action: "send",
              message: {
                id: last.id,
                role: "user",
                parts: last.parts.filter(
                  (p): p is { type: "text"; text: string } =>
                    p.type === "text"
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

  const {
    messages,
    setMessages,
    sendMessage,
    regenerate,
    status,
    stop,
    error,
    clearError,
  } = useChat<AssistantUIMessage>({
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

  // Context items belong to the user message they were saved with; legacy
  // NULL owners belong to the conversation's first user message.
  const contextItemsByMessage = useMemo(() => {
    const firstUserId = messages.find((m) => m.role === "user")?.id ?? null;
    const map = new Map<string, ContextItemDTO[]>();
    for (const item of contextItems) {
      const ownerId = item.messageId ?? firstUserId;
      if (!ownerId) continue;
      const list = map.get(ownerId);
      if (list) list.push(item);
      else map.set(ownerId, [item]);
    }
    return map;
  }, [contextItems, messages]);

  const truncatedItemIds = useMemo(() => {
    const latestAssistant = [...messages]
      .reverse()
      .find((m) => m.role === "assistant");
    return new Set(latestAssistant?.metadata?.truncatedItemIds ?? []);
  }, [messages]);

  const editKeptItems = useMemo(
    () => editSourceItems.filter((item) => editKeptIds.has(item.id)),
    [editSourceItems, editKeptIds]
  );

  const composerChips = useMemo<ComposerChip[]>(() => {
    if (editingMessageId) {
      return [
        ...editKeptItems.map((item) => ({
          key: `ctx:${item.id}`,
          title: item.title,
          kind: "context" as const,
          articleId: item.articleId,
          originalDeleted: item.articleId === null,
        })),
        ...editNewAttachments.map((article) => ({
          key: `article:${article.id}`,
          title: article.title,
          kind: "pending" as const,
          articleId: article.id,
          article,
        })),
      ];
    }
    return pendingAttachments.map((article) => ({
      key: `article:${article.id}`,
      title: article.title,
      kind: "pending" as const,
      articleId: article.id,
      article,
    }));
  }, [editingMessageId, editKeptItems, editNewAttachments, pendingAttachments]);

  // Articles already attached to a remaining message (or pending chip): the @
  // menu marks these as attached and selecting one only inserts its text.
  const attachedArticleIds = useMemo(() => {
    const ids = new Set<string>();
    if (editingMessageId) {
      const targetIndex = messages.findIndex(
        (m) => m.id === editingMessageId
      );
      const earlierIds = new Set(
        targetIndex >= 0
          ? messages.slice(0, targetIndex).map((m) => m.id)
          : []
      );
      const firstUserId = messages.find((m) => m.role === "user")?.id ?? null;
      for (const item of contextItems) {
        if (!item.articleId) continue;
        const ownerId = item.messageId ?? firstUserId;
        if (ownerId && earlierIds.has(ownerId)) ids.add(item.articleId);
      }
      for (const item of editKeptItems) {
        if (item.articleId) ids.add(item.articleId);
      }
      for (const article of editNewAttachments) ids.add(article.id);
    } else {
      for (const item of contextItems) {
        if (item.articleId) ids.add(item.articleId);
      }
      for (const article of pendingAttachments) ids.add(article.id);
    }
    return ids;
  }, [
    editingMessageId,
    messages,
    contextItems,
    editKeptItems,
    editNewAttachments,
    pendingAttachments,
  ]);

  const handleAttachArticle = useCallback(
    (article: CurrentArticleInfo) => {
      if (editingMessageId) {
        if (attachedArticleIds.has(article.id)) return;
        if (
          editKeptIds.size + editNewAttachments.length >=
          MAX_ATTACHED_ARTICLES
        ) {
          toast.error(
            `A message can attach at most ${MAX_ATTACHED_ARTICLES} articles.`
          );
          return;
        }
        setEditNewAttachments((prev) =>
          prev.some((item) => item.id === article.id)
            ? prev
            : [...prev, article]
        );
        return;
      }
      if (contextItems.some((item) => item.articleId === article.id)) return;
      attachPending(article, true);
    },
    [
      editingMessageId,
      attachedArticleIds,
      contextItems,
      editKeptIds,
      editNewAttachments,
      attachPending,
    ]
  );

  const handleRemoveChip = useCallback(
    (key: string) => {
      if (editingMessageId) {
        if (key.startsWith("ctx:")) {
          const itemId = key.slice(4);
          setEditKeptIds((prev) => {
            if (!prev.has(itemId)) return prev;
            const next = new Set(prev);
            next.delete(itemId);
            return next;
          });
        } else if (key.startsWith("article:")) {
          const articleId = key.slice(8);
          setEditNewAttachments((prev) =>
            prev.filter((article) => article.id !== articleId)
          );
        }
        return;
      }
      if (key.startsWith("article:")) {
        removePending(key.slice(8));
      }
    },
    [editingMessageId, removePending]
  );

  // Undo brought a deleted mention back, so its chip returns too.
  const handleRestoreChip = useCallback(
    (key: string, article?: CurrentArticleInfo) => {
      const itemId = key.startsWith("ctx:") ? key.slice(4) : null;
      if (itemId && editSourceItems.some((item) => item.id === itemId)) {
        setEditKeptIds((prev) => new Set(prev).add(itemId));
      } else if (article) {
        handleAttachArticle(article);
      }
    },
    [editSourceItems, handleAttachArticle]
  );

  const handleSend = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || isBusy) return;

      clearError();
      setInput("");

      const attachArticleIds = pendingAttachments.map((a) => a.id);
      const messageId = crypto.randomUUID?.() ?? `msg-${Date.now()}`;
      sendAcceptedRef.current = false;
      requestKindRef.current = "send";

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

  const handleEditSubmit = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || isBusy || !editingMessageId) return;

      clearError();
      const targetId = editingMessageId;
      const snapshot = cloneMessages(messages);
      const keepContextItemIds = [...editKeptIds];
      const attachArticleIds = editNewAttachments.map((a) => a.id);
      sendAcceptedRef.current = false;
      requestKindRef.current = "edit";

      try {
        await sendMessage(
          {
            id: targetId,
            role: "user",
            parts: [{ type: "text", text: trimmed }],
            messageId: targetId,
          },
          {
            body: {
              action: "edit",
              messageId: targetId,
              keepContextItemIds,
              ...(attachArticleIds.length > 0 ? { attachArticleIds } : {}),
              ...(selectedModelId ? { modelId: selectedModelId } : {}),
              ...(selectedEffort ? { effort: selectedEffort } : {}),
            },
          }
        );
        if (!sendAcceptedRef.current) {
          // Stay in edit mode with the edited text and kept/new chips.
          setMessages(snapshot);
          return;
        }
        void loadConversation(false);
      } catch (err) {
        if (!sendAcceptedRef.current) setMessages(snapshot);
        toast.error(err instanceof Error ? err.message : "Failed to edit message");
      }
    },
    [
      isBusy,
      editingMessageId,
      messages,
      clearError,
      editKeptIds,
      editNewAttachments,
      sendMessage,
      setMessages,
      loadConversation,
      selectedModelId,
      selectedEffort,
    ]
  );

  const executeRegenerate = useCallback(
    async (targetMessage: AssistantUIMessage) => {
      if (isBusy) return;
      clearError();
      const snapshot = cloneMessages(messages);
      sendAcceptedRef.current = false;
      requestKindRef.current = "regenerate";

      try {
        await regenerate({
          messageId: targetMessage.id,
          body: {
            action: "regenerate",
            messageId: targetMessage.id,
            ...(selectedModelId ? { modelId: selectedModelId } : {}),
            ...(selectedEffort ? { effort: selectedEffort } : {}),
          },
        });
        if (!sendAcceptedRef.current) {
          setMessages(snapshot);
          return;
        }
        void loadConversation(false);
      } catch (err) {
        if (!sendAcceptedRef.current) setMessages(snapshot);
        toast.error(
          err instanceof Error ? err.message : "Failed to regenerate reply"
        );
      }
    },
    [
      isBusy,
      clearError,
      messages,
      regenerate,
      setMessages,
      loadConversation,
      selectedModelId,
      selectedEffort,
    ]
  );

  const startEdit = useCallback(
    (targetMessage: AssistantUIMessage) => {
      if (isBusy) return;
      const targetIndex = messages.findIndex((m) => m.id === targetMessage.id);
      if (targetIndex === -1) return;
      const firstUserId = messages.find((m) => m.role === "user")?.id ?? null;
      const items = contextItems.filter((item) => {
        const ownerId = item.messageId ?? firstUserId;
        return ownerId === targetMessage.id;
      });

      savedDraftRef.current = { input };
      setEditingMessageId(targetMessage.id);
      setEditSourceItems(items);
      setEditKeptIds(new Set(items.map((i) => i.id)));
      setEditNewAttachments([]);
      setInput(getMessageText(targetMessage));
    },
    [isBusy, messages, contextItems, input]
  );

  const runAction = useCallback(
    (action: PendingConfirmAction) => {
      if (action.kind === "edit") {
        void handleEditSubmit(action.text);
        return;
      }
      const target = messages.find((m) => m.id === action.messageId);
      if (target) void executeRegenerate(target);
    },
    [messages, handleEditSubmit, executeRegenerate]
  );

  // Ask first when later turns would be discarded, at the moment that does it.
  const requestAction = useCallback(
    (action: PendingConfirmAction) => {
      if (isBusy) return;
      const targetIndex = messages.findIndex((m) => m.id === action.messageId);
      const hasLaterTurn =
        targetIndex !== -1 &&
        messages.slice(targetIndex + 1).some((m) => m.role === "user");
      if (hasLaterTurn) setConfirmAction(action);
      else runAction(action);
    },
    [isBusy, messages, runAction]
  );

  const handleConfirmAction = useCallback(() => {
    setConfirmAction(null);
    if (confirmAction) runAction(confirmAction);
  }, [confirmAction, runAction]);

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
  // An open @ mention menu owns Escape first.
  useEffect(() => {
    if (!isBusy) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (mentionMenuOpenRef.current) return;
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

  const isEditing = editingMessageId !== null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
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
                  ? `${pendingAttachments.length} article${pendingAttachments.length === 1 ? "" : "s"} attached to this conversation.`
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
              const items =
                msg.role === "user"
                  ? contextItemsByMessage.get(msg.id) ?? []
                  : undefined;
              return (
                <MessageBubble
                  key={msg.id}
                  message={msg}
                  reasoningStyle={model?.reasoningStyle ?? null}
                  contextItems={items}
                  truncatedItemIds={truncatedItemIds}
                  disabled={isBusy || isEditing}
                  onEdit={
                    msg.role === "user"
                      ? () => startEdit(msg)
                      : undefined
                  }
                  onRegenerate={
                    msg.role === "assistant"
                      ? () =>
                          requestAction({
                            kind: "regenerate",
                            messageId: msg.id,
                          })
                      : undefined
                  }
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
        {!isEditing && currentArticle && !isArticleAttached && (
          <button
            type="button"
            onClick={() => attachPending(currentArticle)}
            className="mb-2 flex w-full items-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/30 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
          >
            <Paperclip size={12} className="shrink-0 text-primary" aria-hidden />
            <span className="truncate">Attach “{currentArticle.title}”</span>
          </button>
        )}

        <Composer
          value={input}
          onValueChange={setInput}
          chips={composerChips}
          onRemoveChip={handleRemoveChip}
          onRestoreChip={handleRestoreChip}
          toolbar={
            selectedModel && (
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
            )
          }
          editing={isEditing}
          onCancelEdit={finishEdit}
          attachedArticleIds={attachedArticleIds}
          currentArticle={currentArticle}
          onAttachArticle={handleAttachArticle}
          onSubmit={(text) => {
            if (!editingMessageId) void handleSend(text);
            else if (text.trim()) {
              requestAction({ kind: "edit", messageId: editingMessageId, text });
            }
          }}
          onStop={handleStop}
          isBusy={isBusy}
          stopping={stopping}
          onMentionMenuOpenChange={handleMentionMenuOpenChange}
        />
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        title={
          confirmAction?.kind === "edit"
            ? "Save this edit?"
            : "Regenerate this reply?"
        }
        description={
          confirmAction?.kind === "edit"
            ? "Saving this edit will permanently remove all later messages and their attached articles from this conversation."
            : "Regenerating this reply will permanently remove all later messages and their attached articles from this conversation."
        }
        confirmLabel={confirmAction?.kind === "edit" ? "Save and resend" : "Regenerate"}
        variant="danger"
        onCancel={() => setConfirmAction(null)}
        onConfirm={handleConfirmAction}
      />
    </div>
  );
}
