"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { AlertTriangle, Loader2, Paperclip } from "lucide-react";
import { toast } from "sonner";
import { ModelPicker } from "@/components/ai/ModelPicker";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  availableEfforts,
  effortLabel,
  resolveEffort,
  type EffortLevel,
} from "@/lib/ai/effort";
import {
  buildConversationInstructions,
  estimateNextRequestTokens,
  extractTextFromParts,
  planCompactionRange,
  type BudgetMessage,
} from "@/lib/ai/conversation/budget";
import { useAssistant } from "./AssistantProvider";
import { AgentIcon } from "@/components/agent-icon";
import {
  ALL_TOOL_NAMES,
  isCatalogToolName,
} from "@/lib/ai/tools/catalog";
import {
  READING_ASSISTANT_ICON,
  READING_ASSISTANT_NAME,
} from "@/lib/ai/agents-shared";
import { BLANK_PAGE_COMMAND_COUNT } from "@/lib/ai/preset-commands-shared";
import { CompactionDivider } from "./CompactionDivider";
import { Composer, type ComposerChip } from "./Composer";
import { ContextUsageMeter } from "./ContextUsageMeter";
import { MessageBubble } from "./MessageBubble";
import {
  MAX_ATTACHED_ARTICLES,
  type AssistantUIMessage,
  type ChatModelDTO,
  type ChatModelsData,
  type ContextItemDTO,
  type ConversationActivityDTO,
  type ConversationAgentDTO,
  type ConversationApprovalDTO,
  type ConversationCompactionDTO,
  type ConversationDetailDTO,
  type ConversationMessageDTO,
  type CurrentArticleInfo,
  type PendingChatRequestDTO,
} from "./types";

const STOP_RETRY_ATTEMPTS = 6;
const STOP_RETRY_DELAY_MS = 200;
const ACTIVITY_POLL_MS = 1500;
const SERVER_POLL_MS = 2500;

function dtoToUIMessage(m: ConversationMessageDTO): AssistantUIMessage {
  const parts: AssistantUIMessage["parts"] = [];
  const approvals = m.approvals ?? [];
  const approvalsByCallId = new Map(
    approvals.map((a) => [a.toolCallId, a])
  );
  if (Array.isArray(m.parts)) {
    // Index tool results so tool calls render with their matched result (or
    // as interrupted if the reply stopped/failed before the tool returned).
    const resultsByCallId = new Map<string, Record<string, unknown>>();
    for (const raw of m.parts) {
      if (
        raw &&
        typeof raw === "object" &&
        raw.type === "tool-result" &&
        typeof raw.toolCallId === "string" &&
        !resultsByCallId.has(raw.toolCallId)
      ) {
        resultsByCallId.set(raw.toolCallId, raw);
      }
    }

    for (const p of m.parts) {
      if (!p || typeof p !== "object") continue;
      if (p.type === "text" && typeof p.text === "string") {
        parts.push({ type: "text", text: p.text });
      } else if (p.type === "reasoning" && typeof p.text === "string") {
        if (p.text.length > 0) {
          parts.push({ type: "reasoning", text: p.text });
        }
      } else if (
        p.type === "tool-call" &&
        typeof p.toolCallId === "string" &&
        typeof p.toolName === "string"
      ) {
        const result = resultsByCallId.get(p.toolCallId);
        const approval = approvalsByCallId.get(p.toolCallId);
        if (result) {
          if (result.isError === true) {
            parts.push({
              type: "dynamic-tool",
              toolName: p.toolName,
              toolCallId: p.toolCallId,
              state: "output-error",
              input: p.input ?? {},
              errorText:
                typeof result.errorText === "string"
                  ? result.errorText
                  : "Tool execution failed.",
            });
          } else {
            parts.push({
              type: "dynamic-tool",
              toolName: p.toolName,
              toolCallId: p.toolCallId,
              state: "output-available",
              input: p.input ?? {},
              output: result.output ?? null,
            });
          }
        } else if (
          approval &&
          (approval.status === "pending" || approval.status === "executing")
        ) {
          if (approval.auto) {
            parts.push({
              type: "dynamic-tool",
              toolName: p.toolName,
              toolCallId: p.toolCallId,
              state: "input-available",
              input: p.input ?? {},
            });
          } else {
            parts.push({
              type: "dynamic-tool",
              toolName: p.toolName,
              toolCallId: p.toolCallId,
              state: "approval-requested",
              input: p.input ?? {},
              approval: { id: approval.id },
            } as AssistantUIMessage["parts"][number]);
          }
        } else if (
          (m.status === "streaming" || m.status === "awaiting_approval") &&
          [
            "fetch_url",
            "tag_articles",
            "bookmark_articles",
            "mark_articles_read",
            "subscribe_feed",
            "create_alert_rule",
          ].includes(p.toolName)
        ) {
          // Live approval request arrived before the durable row was saved
          // (or the GET raced the finish transaction): show as preparing.
          parts.push({
            type: "dynamic-tool",
            toolName: p.toolName,
            toolCallId: p.toolCallId,
            state: "approval-requested",
            input: p.input ?? {},
          } as AssistantUIMessage["parts"][number]);
        } else if (m.status === "streaming") {
          parts.push({
            type: "dynamic-tool",
            toolName: p.toolName,
            toolCallId: p.toolCallId,
            state: "input-available",
            input: p.input ?? {},
          });
        } else {
          parts.push({
            type: "dynamic-tool",
            toolName: p.toolName,
            toolCallId: p.toolCallId,
            state: "output-error",
            input: p.input ?? {},
            errorText: "Interrupted before completion",
          });
        }
      }
      // Unknown or invalid stored parts are ignored defensively.
    }
  }

  return {
    id: m.id,
    role: m.role,
    parts,
    metadata: {
      seq: m.seq,
      createdAt: m.createdAt,
      estimatedTokens: m.estimatedTokens,
      modelId: m.modelId,
      modelLabel: m.modelLabel,
      effort: m.effort,
      omittedTurns: m.omittedTurns,
      truncatedItemIds: m.truncatedItemIds ?? [],
      inputTokens: m.inputTokens,
      lastStepInputTokens: m.lastStepInputTokens ?? null,
      outputTokens: m.outputTokens,
      reasoningTokens: m.reasoningTokens,
      toolStepLimitReached: Boolean(m.toolStepLimitReached),
      budgetLimitReached: Boolean(m.budgetLimitReached),
      status: m.status,
      error: m.error,
      approvals,
      hasExecutedActions: Boolean(m.hasExecutedActions),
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
  | { kind: "edit"; messageId: string; text: string; hasExecutedActions?: boolean }
  | { kind: "regenerate"; messageId: string; hasExecutedActions?: boolean };

/** useChat puts the raw response body in the message; show its `error` text. */
function chatErrorText(err: Error): string {
  try {
    const parsed: unknown = JSON.parse(err.message);
    const text = (parsed as { error?: unknown } | null)?.error;
    if (typeof text === "string" && text) return text;
  } catch {
    // Not JSON: already readable.
  }
  return err.message || "AI request failed";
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
    agents,
    agentsLoaded,
    agentsFetched,
    refreshAgents,
    presetCommands,
    presetCommandsLoaded,
    customInstructions,
    language,
    newAgentId,
    setNewAgentId,
    setActiveAgentDisplay,
  } = useAssistant();

  const [input, setInput] = useState("");
  const [contextItems, setContextItems] = useState<ContextItemDTO[]>([]);
  const [compaction, setCompaction] = useState<ConversationCompactionDTO | null>(
    null
  );
  const [serverActivity, setServerActivity] =
    useState<ConversationActivityDTO | null>(null);
  const [manualCompacting, setManualCompacting] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(!isNew);
  const [historyReady, setHistoryReady] = useState(isNew);
  const [dbStreaming, setDbStreaming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [suppressError, setSuppressError] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [chatModels, setChatModels] = useState<ChatModelsData | null>(null);
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [selectedEffort, setSelectedEffort] = useState<EffortLevel | null>(null);
  const [selectionReady, setSelectionReady] = useState(false);
  const [conversationAgent, setConversationAgent] =
    useState<ConversationAgentDTO | null>(null);
  const selectionInitializedRef = useRef(false);
  const modelTouchedRef = useRef(false);
  const prevNewAgentDefaultKeyRef = useRef<string | null>(null);
  const sendLockRef = useRef(false);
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
  const [answeringApprovalId, setAnsweringApprovalId] = useState<string | null>(
    null
  );
  const answeringRef = useRef(false);

  const scrollEndRef = useRef<HTMLDivElement>(null);
  const menuOpenRef = useRef(false);
  const popoverOpenRef = useRef(false);
  const inputRef = useRef(input);
  const contextItemsRef = useRef(contextItems);

  useEffect(() => {
    inputRef.current = input;
  }, [input]);

  useEffect(() => {
    contextItemsRef.current = contextItems;
  }, [contextItems]);

  const handleMenuOpenChange = useCallback((open: boolean) => {
    menuOpenRef.current = open;
  }, []);

  const handlePopoverOpenChange = useCallback((open: boolean) => {
    popoverOpenRef.current = open;
    setPopoverOpen(open);
  }, []);

  // Set per send/edit/regenerate: which request is in flight and whether the
  // server accepted it (started a reply), cancelled it during compaction, or
  // continued after a lost HTTP response.
  const sendAcceptedRef = useRef(false);
  const cancelledResponseRef = useRef(false);
  const lostResponseAdoptedRef = useRef(false);
  const streamMismatchRef = useRef(false);
  const answerFailureMessageRef = useRef<string | null>(null);
  const requestKindRef = useRef<"send" | "edit" | "regenerate" | "answer">("send");
  const requestMetaRef = useRef<{ messageId: string; text: string } | null>(null);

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
      if (json?.data) {
        setContextItems(json.data.contextItems);
        setCompaction(json.data.compaction ?? null);
        setServerActivity(json.data.activity ?? null);
        if (json.data.agent) {
          setConversationAgent(json.data.agent as ConversationAgentDTO);
        }
      }
    } catch {
      /* loadConversation runs once the reply finishes */
    }
  }, [conversationId]);

  // Poll only activity while a local send/edit/regenerate POST is still pending;
  // do NOT call setMessages because useChat owns the optimistic message.
  const pollActivityOnly = useCallback(async () => {
    try {
      const res = await fetch(`/api/conversations/${conversationId}`);
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      const conv = json?.data as ConversationDetailDTO | undefined;
      if (!conv) return;
      // The request settled while this poll was in flight: its answer is stale.
      if (sendAcceptedRef.current || cancelledResponseRef.current) return;
      setServerActivity(conv.activity ?? null);
      if (conv.activity?.phase !== "compacting") {
        setContextItems(conv.contextItems);
        setCompaction(conv.compaction ?? null);
      }
    } catch {
      /* ignore transient polling failures */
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

  const adoptIfServerHasProgress = useCallback(async (): Promise<boolean> => {
    try {
      const checkRes = await fetch(`/api/conversations/${conversationId}`);
      if (!checkRes.ok) return false;
      const json = await checkRes.json().catch(() => null);
      const conv = json?.data as ConversationDetailDTO | undefined;
      if (!conv) return false;

      const meta = requestMetaRef.current;
      const kind = requestKindRef.current;
      const hasActivity = Boolean(conv.activity);
      const hasStreamingMsg = conv.messages.some((m) => m.status === "streaming");
      const messageSaved =
        meta !== null &&
        ((kind === "send" && conv.messages.some((m) => m.id === meta.messageId)) ||
          (kind === "edit" &&
            conv.messages.some(
              (m) =>
                m.id === meta.messageId &&
                m.role === "user" &&
                extractTextFromParts(m.parts) === meta.text
            )) ||
          (kind === "regenerate" &&
            (hasStreamingMsg || !conv.messages.some((m) => m.id === meta.messageId))));

      if (hasActivity || hasStreamingMsg || messageSaved) {
        lostResponseAdoptedRef.current = true;
        setSuppressError(true);
        setServerActivity(conv.activity ?? null);
        setDbStreaming(hasStreamingMsg);
        setContextItems(conv.contextItems);
        setCompaction(conv.compaction ?? null);
        acceptSend();
        return true;
      }
    } catch {
      /* unable to check server state; fall back to normal rejection */
    }
    return false;
  }, [conversationId, acceptSend]);

  const transport = useMemo(
    () =>
      new DefaultChatTransport<AssistantUIMessage>({
        api: "/api/chat",
        fetch: async (url, init) => {
          let requestAction: unknown;
          try {
            const parsed =
              typeof init?.body === "string" ? JSON.parse(init.body) : null;
            requestAction =
              parsed && typeof parsed === "object"
                ? (parsed as { action?: unknown }).action
                : undefined;
          } catch {
            requestAction = undefined;
          }
          let res: Response;
          try {
            res = await fetch(url, init);
          } catch (err) {
            if (!cancelledResponseRef.current) {
              await adoptIfServerHasProgress();
            }
            throw err;
          }
          if (res.ok) {
            const contentType = res.headers.get("content-type") ?? "";
            if (
              requestAction === "answer" &&
              contentType.includes("application/json") &&
              !contentType.includes("text/event-stream")
            ) {
              // Another tab may have answered so this answer did not resume
              // generation; reload server state instead of parsing JSON as a
              // UI message stream.
              streamMismatchRef.current = true;
              setSuppressError(true);
              try {
                await res.body?.cancel();
              } catch {
                /* ignore */
              }
              throw new Error("answer_stream_mismatch");
            }
            acceptSend();
            return res;
          }
          const contentType = res.headers.get("content-type") ?? "";
          if (contentType.includes("application/json")) {
            const json = await res.clone().json().catch(() => null);
            if (json && typeof json.error === "string") {
              if (json.code === "compaction_cancelled") {
                cancelledResponseRef.current = true;
                setSuppressError(true);
              }
              if (requestAction === "answer") {
                answerFailureMessageRef.current = json.error;
                setSuppressError(true);
                throw new Error(json.error);
              }
              return res;
            }
          }
          // Non-JSON error (e.g. proxy timeout HTML): verify server state
          // before returning the draft to the user.
          if (!cancelledResponseRef.current) {
            await adoptIfServerHasProgress();
          }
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
          const agentId =
            typeof body?.agentId === "string" && body.agentId
              ? body.agentId
              : null;

          if (action === "answer") {
            const targetId =
              typeof body?.messageId === "string" && body.messageId
                ? body.messageId
                : "";
            const approvalId =
              typeof body?.approvalId === "string" && body.approvalId
                ? body.approvalId
                : "";
            const decision =
              typeof body?.decision === "string" && body.decision
                ? body.decision
                : "";
            return {
              body: {
                conversationId,
                action: "answer",
                messageId: targetId,
                approvalId,
                decision,
              },
            };
          }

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
              ...(agentId ? { agentId } : {}),
              ...(modelId ? { modelId } : {}),
              ...(effort ? { effort } : {}),
            },
          };
        },
      }),
    [conversationId, acceptSend, adoptIfServerHasProgress]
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
      // Refresh metadata/context items/compaction from server once finished
      void loadConversation(false);
    },
    onError: (err) => {
      if (
        cancelledResponseRef.current ||
        lostResponseAdoptedRef.current ||
        streamMismatchRef.current ||
        answerFailureMessageRef.current
      ) {
        return;
      }
      toast.error(chatErrorText(err));
    },
  });

  const statusRef = useRef(status);
  const messagesRef = useRef(messages);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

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

        const hasStreaming = conv.messages.some((m) => m.status === "streaming");
        setContextItems(conv.contextItems);
        setCompaction(conv.compaction ?? null);
        setServerActivity(conv.activity ?? null);
        setConversationAgent(conv.agent ?? null);
        setMessages(conv.messages.map(dtoToUIMessage));
        setDbStreaming(hasStreaming);
        if (!conv.activity && !hasStreaming) {
          setManualCompacting(false);
        }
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

  const selectedNewAgent = useMemo(() => {
    // Right after the first send the server's copy is not loaded yet, so keep
    // using the picked agent until it is.
    if ((!isNew && conversationAgent) || !newAgentId) return null;
    return agents.find((agent) => agent.id === newAgentId) ?? null;
  }, [isNew, conversationAgent, newAgentId, agents]);

  const effectiveConversationAgent = useMemo<ConversationAgentDTO | null>(() => {
    if (isNew || !conversationAgent) return null;
    if (conversationAgent.deleted) {
      return {
        id: null,
        name: READING_ASSISTANT_NAME,
        icon: READING_ASSISTANT_ICON,
        deleted: true,
        previousName: conversationAgent.previousName,
        prompt: "",
        tools: [...ALL_TOOL_NAMES],
        modelId: null,
        effort: null,
      };
    }
    const liveAgent = conversationAgent.id
      ? agents.find((agent) => agent.id === conversationAgent.id) ?? null
      : null;
    return {
      id: conversationAgent.id,
      name: liveAgent?.name ?? conversationAgent.name,
      icon: liveAgent?.icon ?? conversationAgent.icon,
      deleted: false,
      previousName: conversationAgent.previousName,
      prompt: liveAgent?.prompt ?? conversationAgent.prompt ?? "",
      tools: liveAgent?.tools ?? conversationAgent.tools ?? [...ALL_TOOL_NAMES],
      modelId: liveAgent ? liveAgent.modelId : conversationAgent.modelId ?? null,
      effort: liveAgent ? liveAgent.effort : conversationAgent.effort ?? null,
    };
  }, [isNew, conversationAgent, agents]);

  // The agent list can be older or newer than this conversation (agents may be
  // created or deleted elsewhere), so only the server decides it was deleted.
  const conversationAgentId = conversationAgent?.id ?? null;
  useEffect(() => {
    if (isNew || !agentsFetched || !conversationAgentId) return;
    if (agents.some((agent) => agent.id === conversationAgentId)) return;
    void refreshContextItems();
  }, [isNew, agentsFetched, agents, conversationAgentId, refreshContextItems]);

  const activeAgentSource = useMemo(() => {
    if (isNew) {
      return selectedNewAgent
        ? {
            id: selectedNewAgent.id,
            name: selectedNewAgent.name,
            icon: selectedNewAgent.icon,
            deleted: false,
            previousName: null as string | null,
          }
        : {
            id: null,
            name: READING_ASSISTANT_NAME,
            icon: READING_ASSISTANT_ICON,
            deleted: false,
            previousName: null as string | null,
          };
    }
    if (!effectiveConversationAgent) return null;
    return {
      id: effectiveConversationAgent.id,
      name: effectiveConversationAgent.name,
      icon: effectiveConversationAgent.icon,
      deleted: effectiveConversationAgent.deleted,
      previousName: effectiveConversationAgent.previousName,
    };
  }, [isNew, selectedNewAgent, effectiveConversationAgent]);

  useEffect(() => {
    if (!activeAgentSource) return;
    setActiveAgentDisplay({
      id: activeAgentSource.id,
      name: activeAgentSource.name,
      icon: activeAgentSource.icon,
      deleted: activeAgentSource.deleted,
      previousName: activeAgentSource.previousName,
    });
  }, [activeAgentSource, setActiveAgentDisplay]);

  const effectiveAgentPrompt =
    (effectiveConversationAgent ?? selectedNewAgent)?.prompt ?? "";
  const effectiveAllowedToolNames = useMemo(() => {
    const raw =
      (effectiveConversationAgent ?? selectedNewAgent)?.tools ?? ALL_TOOL_NAMES;
    return [...new Set(raw.filter(isCatalogToolName))];
  }, [selectedNewAgent, effectiveConversationAgent]);

  const applyPreferredModel = useCallback(
    (
      candidates: Array<{
        modelId?: string | null;
        effort?: string | null;
      }>
    ) => {
      const allModels = modelEntries.map(({ model }) => model);
      if (!chatModels || allModels.length === 0) {
        setSelectedModelId(null);
        setSelectedEffort(null);
        return;
      }
      let nextModel: ChatModelDTO | null = null;
      let nextEffort: EffortLevel | null = null;
      const ordered = [
        ...candidates,
        {
          modelId: chatModels.default?.modelId ?? null,
          effort: chatModels.default?.effort ?? null,
        },
      ];
      for (const candidate of ordered) {
        if (!candidate.modelId) continue;
        const match =
          allModels.find((model) => model.id === candidate.modelId) ?? null;
        if (!match) continue;
        nextModel = match;
        nextEffort = resolveEffort(
          match,
          candidate.effort ?? match.defaultEffort
        );
        break;
      }
      if (!nextModel) {
        nextModel = allModels[0];
        nextEffort = resolveEffort(nextModel, null);
      }
      setSelectedModelId(nextModel.id);
      setSelectedEffort(nextEffort);
    },
    [chatModels, modelEntries]
  );

  // Initialize the picker once both the conversation and model list are known.
  // Later refetches (polling, onFinish) must not overwrite the user's choice.
  useEffect(() => {
    if (selectionInitializedRef.current) return;
    if (!modelsLoaded || !historyReady) return;
    if (isNew && !agentsLoaded) return;
    selectionInitializedRef.current = true;
    prevNewAgentDefaultKeyRef.current = isNew
      ? `${selectedNewAgent?.id ?? ""}|${selectedNewAgent?.modelId ?? ""}|${selectedNewAgent?.effort ?? ""}`
      : null;

    const candidates: Array<{ modelId?: string | null; effort?: string | null }> =
      [];
    if (!startedAsNewRef.current) {
      const lastAssistant = initialAssistantRef.current;
      if (lastAssistant?.modelId) {
        candidates.push({
          modelId: lastAssistant.modelId,
          effort: lastAssistant.effort,
        });
      }
      if (effectiveConversationAgent?.modelId) {
        candidates.push({
          modelId: effectiveConversationAgent.modelId,
          effort: effectiveConversationAgent.effort,
        });
      }
    } else if (selectedNewAgent?.modelId) {
      candidates.push({
        modelId: selectedNewAgent.modelId,
        effort: selectedNewAgent.effort,
      });
    }
    applyPreferredModel(candidates);
    setSelectionReady(true);
  }, [
    modelsLoaded,
    historyReady,
    isNew,
    agentsLoaded,
    selectedNewAgent,
    effectiveConversationAgent,
    applyPreferredModel,
  ]);

  // Switching agents (or editing the selected agent's default model) in a new
  // conversation follows the agent default unless the user picked by hand.
  useEffect(() => {
    if (!isNew || !selectionInitializedRef.current) return;
    const key = `${selectedNewAgent?.id ?? ""}|${selectedNewAgent?.modelId ?? ""}|${selectedNewAgent?.effort ?? ""}`;
    if (prevNewAgentDefaultKeyRef.current === key) return;
    prevNewAgentDefaultKeyRef.current = key;
    if (modelTouchedRef.current) return;
    const candidates: Array<{ modelId?: string | null; effort?: string | null }> =
      selectedNewAgent?.modelId
        ? [{ modelId: selectedNewAgent.modelId, effort: selectedNewAgent.effort }]
        : [];
    applyPreferredModel(candidates);
  }, [isNew, selectedNewAgent, applyPreferredModel]);

  const selectedModel = selectedModelId
    ? modelById.get(selectedModelId) ?? null
    : null;
  const effortOptions = selectedModel ? availableEfforts(selectedModel) : [];

  const handleModelChange = useCallback(
    (nextModelId: string) => {
      const nextModel = modelById.get(nextModelId);
      if (!nextModel) return;
      modelTouchedRef.current = true;
      setSelectedModelId(nextModel.id);
      // Keep the current effort when supported; otherwise use the new default.
      setSelectedEffort(resolveEffort(nextModel, selectedEffort));
    },
    [modelById, selectedEffort]
  );

  const handleEffortChange = useCallback((effort: EffortLevel) => {
    modelTouchedRef.current = true;
    setSelectedEffort(effort);
  }, []);

  // Poll only `activity` while a local send/edit/regenerate POST is pending so
  // "Compacting…" displays without overwriting useChat's optimistic message.
  useEffect(() => {
    if (status !== "submitted" || sendAcceptedRef.current) return;
    const initial = setTimeout(() => {
      if (!sendAcceptedRef.current) void pollActivityOnly();
    }, 400);
    const timer = setInterval(() => {
      if (!sendAcceptedRef.current) void pollActivityOnly();
    }, ACTIVITY_POLL_MS);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [status, pollActivityOnly]);

  // Poll the full conversation when the server is compacting or streaming and
  // no local useChat stream is active (reopened tab, manual compact, lost response).
  useEffect(() => {
    const serverBusy = dbStreaming || serverActivity !== null || manualCompacting;
    if (!serverBusy || status === "streaming" || status === "submitted") return;
    const timer = setInterval(() => {
      void loadConversation(false);
    }, SERVER_POLL_MS);
    return () => clearInterval(timer);
  }, [dbStreaming, serverActivity, manualCompacting, status, loadConversation]);

  // Scroll to bottom when messages change
  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, status]);

  const isCompacting = serverActivity?.phase === "compacting" || manualCompacting;
  const isBusy =
    status === "submitted" ||
    status === "streaming" ||
    dbStreaming ||
    serverActivity !== null ||
    isCompacting;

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

  const pendingApprovalCount = useMemo(
    () =>
      messages.reduce(
        (count, m) =>
          count +
          (m.metadata?.approvals ?? []).filter((a) => a.status === "pending")
            .length,
        0
      ),
    [messages]
  );

  const hasWaitingApproval = useMemo(
    () =>
      pendingApprovalCount > 0 ||
      messages.some((m) => m.metadata?.status === "awaiting_approval"),
    [messages, pendingApprovalCount]
  );

  // Refresh sidebar/article lists after an action succeeds (including
  // approvals answered from another tab and actions run under an allowance).
  const doneApprovalKey = useMemo(
    () =>
      messages
        .map((m) =>
          (m.metadata?.approvals ?? [])
            .filter((a) => a.status === "done")
            .map((a) => a.id)
            .join(",")
        )
        .join("|"),
    [messages]
  );
  // Null until history is loaded: actions done before that are not news.
  const prevDoneApprovalKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!historyReady) return;
    const previous = prevDoneApprovalKeyRef.current;
    prevDoneApprovalKeyRef.current = doneApprovalKey;
    if (previous === null || previous === doneApprovalKey) return;
    window.dispatchEvent(new Event("feed:read-changed"));
    window.dispatchEvent(new Event("assistant:library-changed"));
  }, [historyReady, doneApprovalKey]);

  const budgetMessages = useMemo<BudgetMessage[]>(() => {
    let nextSeq = 1;
    return messages.map((m) => {
      const seq = typeof m.metadata?.seq === "number" ? m.metadata.seq : nextSeq;
      nextSeq = seq + 1;
      return {
        id: m.id,
        seq,
        role: m.role === "assistant" ? "assistant" : "user",
        status: m.metadata?.status,
        parts: m.parts,
        estimatedTokens: m.metadata?.estimatedTokens,
        modelId: m.metadata?.modelId ?? null,
        inputTokens: m.metadata?.inputTokens ?? null,
        lastStepInputTokens: m.metadata?.lastStepInputTokens ?? null,
        omittedTurns: m.metadata?.omittedTurns ?? 0,
        truncatedItemIds: m.metadata?.truncatedItemIds ?? [],
        createdAt: m.metadata?.createdAt ?? new Date(0).toISOString(),
      };
    });
  }, [messages]);

  const editKeptItems = useMemo(
    () => editSourceItems.filter((item) => editKeptIds.has(item.id)),
    [editSourceItems, editKeptIds]
  );

  const meterEstimate = useMemo(() => {
    if (!selectedModel) return null;
    const instructions = buildConversationInstructions(language, new Date(), {
      toolsEnabled: selectedModel.supportsTools,
      allowedToolNames: effectiveAllowedToolNames,
      customInstructions,
      agentPrompt: effectiveAgentPrompt,
    });
    const activePending = editingMessageId
      ? editNewAttachments
      : pendingAttachments;
    return estimateNextRequestTokens({
      model: {
        contextLength: selectedModel.contextLength,
        maxOutput: selectedModel.maxOutput,
        providerKind: selectedModel.effectiveKind,
        effort: selectedEffort,
      },
      selectedModelId: selectedModel.id,
      instructions,
      messages: budgetMessages,
      contextItems: contextItems.map((i) => ({
        id: i.id,
        messageId: i.messageId,
        estimatedTokens: i.estimatedTokens ?? 0,
      })),
      pendingItems: activePending.map((a) => ({
        id: a.id,
        estimatedTokens: a.estimatedTokens ?? 0,
      })),
      effectiveCompaction: compaction,
      draftText: input,
      mode: editingMessageId ? "edit" : "send",
      targetMessageId: editingMessageId,
      editKeptItemIds: editingMessageId ? editKeptIds : null,
    });
  }, [
    selectedModel,
    selectedEffort,
    editingMessageId,
    editNewAttachments,
    pendingAttachments,
    budgetMessages,
    contextItems,
    compaction,
    input,
    editKeptIds,
    language,
    effectiveAllowedToolNames,
    customInstructions,
    effectiveAgentPrompt,
  ]);

  const canCompact = useMemo(() => {
    if (!selectedModel || editingMessageId !== null || hasWaitingApproval) {
      return false;
    }
    return planCompactionRange({
      messages: budgetMessages,
      effectiveCompaction: compaction,
      contextLength: selectedModel.contextLength,
    }).canCompact;
  }, [
    selectedModel,
    editingMessageId,
    hasWaitingApproval,
    budgetMessages,
    compaction,
  ]);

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
      if (isNew && (!agentsLoaded || !modelsLoaded || !selectionReady)) return;
      if (sendLockRef.current) return;
      sendLockRef.current = true;

      try {
        clearError();
        setSuppressError(false);
        setInput("");

        const attachArticleIds = pendingAttachments.map((a) => a.id);
        const messageId = crypto.randomUUID?.() ?? `msg-${Date.now()}`;
        sendAcceptedRef.current = false;
        cancelledResponseRef.current = false;
        lostResponseAdoptedRef.current = false;
        streamMismatchRef.current = false;
        answerFailureMessageRef.current = null;
        requestKindRef.current = "send";
        requestMetaRef.current = { messageId, text: trimmed };

        try {
          await sendMessage(
            { id: messageId, role: "user", parts: [{ type: "text", text: trimmed }] },
            {
              body: {
                ...(attachArticleIds.length > 0 ? { attachArticleIds } : {}),
                ...(isNew && newAgentId ? { agentId: newAgentId } : {}),
                ...(selectedModelId ? { modelId: selectedModelId } : {}),
                ...(selectedEffort ? { effort: selectedEffort } : {}),
              },
            }
          );
          // A rejected or compaction-cancelled send saved nothing: give the text
          // back (the attachments are still pending) so it can be sent again.
          if (!sendAcceptedRef.current) {
            setMessages((prev) => prev.filter((m) => m.id !== messageId));
            setInput((current) => current || trimmed);
            // The picked agent may have been deleted elsewhere.
            if (isNew && newAgentId) void refreshAgents();
            return;
          }
          // After sending completes (or starts), sync contextItems if attachments were sent
          if (attachArticleIds.length > 0 || lostResponseAdoptedRef.current) {
            void loadConversation(false);
          }
        } catch (err) {
          if (!sendAcceptedRef.current) {
            setMessages((prev) => prev.filter((m) => m.id !== messageId));
            setInput((current) => current || trimmed);
          }
          if (!cancelledResponseRef.current && !lostResponseAdoptedRef.current) {
            toast.error(err instanceof Error ? err.message : "Failed to send message");
          }
        }
      } finally {
        sendLockRef.current = false;
      }
    },
    [
      isBusy,
      isNew,
      agentsLoaded,
      modelsLoaded,
      selectionReady,
      newAgentId,
      refreshAgents,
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
      setSuppressError(false);
      const targetId = editingMessageId;
      const snapshot = cloneMessages(messages);
      const keepContextItemIds = [...editKeptIds];
      const attachArticleIds = editNewAttachments.map((a) => a.id);
      sendAcceptedRef.current = false;
      cancelledResponseRef.current = false;
      lostResponseAdoptedRef.current = false;
      streamMismatchRef.current = false;
      answerFailureMessageRef.current = null;
      requestKindRef.current = "edit";
      requestMetaRef.current = { messageId: targetId, text: trimmed };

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
        if (!cancelledResponseRef.current && !lostResponseAdoptedRef.current) {
          toast.error(err instanceof Error ? err.message : "Failed to edit message");
        }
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
      setSuppressError(false);
      const snapshot = cloneMessages(messages);
      sendAcceptedRef.current = false;
      cancelledResponseRef.current = false;
      lostResponseAdoptedRef.current = false;
      streamMismatchRef.current = false;
      answerFailureMessageRef.current = null;
      requestKindRef.current = "regenerate";
      requestMetaRef.current = { messageId: targetMessage.id, text: "" };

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
        if (!cancelledResponseRef.current && !lostResponseAdoptedRef.current) {
          toast.error(
            err instanceof Error ? err.message : "Failed to regenerate reply"
          );
        }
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

  const handleCompactNow = useCallback(async () => {
    if (isBusy || editingMessageId !== null || hasWaitingApproval || !canCompact) return;
    setManualCompacting(true);
    let keepPolling = false;
    try {
      const res = await fetch(`/api/conversations/${conversationId}/compact`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(selectedModelId ? { modelId: selectedModelId } : {}),
          ...(selectedEffort ? { effort: selectedEffort } : {}),
        }),
      });
      if (res.ok) {
        toast.success("Earlier messages compacted");
        await loadConversation(false);
        return;
      }
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const json = await res.json().catch(() => null);
        if (json?.code === "compaction_cancelled") return;
        toast.error(
          typeof json?.error === "string"
            ? json.error
            : "Failed to compact conversation"
        );
        return;
      }
      // Proxy timeout / non-JSON response: check whether compaction is still active.
      const checkRes = await fetch(`/api/conversations/${conversationId}`).catch(
        () => null
      );
      const checkJson = checkRes?.ok
        ? await checkRes.json().catch(() => null)
        : null;
      const conv = checkJson?.data as ConversationDetailDTO | undefined;
      if (conv?.activity?.phase === "compacting") {
        setServerActivity(conv.activity);
        keepPolling = true;
        return;
      }
      toast.error("Failed to compact conversation");
    } catch {
      const checkRes = await fetch(`/api/conversations/${conversationId}`).catch(
        () => null
      );
      const checkJson = checkRes?.ok
        ? await checkRes.json().catch(() => null)
        : null;
      const conv = checkJson?.data as ConversationDetailDTO | undefined;
      if (conv?.activity?.phase === "compacting") {
        setServerActivity(conv.activity);
        keepPolling = true;
        return;
      }
      toast.error("Failed to compact conversation");
    } finally {
      if (!keepPolling) setManualCompacting(false);
    }
  }, [
    isBusy,
    editingMessageId,
    hasWaitingApproval,
    canCompact,
    conversationId,
    selectedModelId,
    selectedEffort,
    loadConversation,
  ]);

  const handleAnswerApproval = useCallback(
    async (
      message: AssistantUIMessage,
      approval: ConversationApprovalDTO,
      decision: "approve" | "reject" | "allow"
    ) => {
      if (answeringRef.current || isBusy) return;
      const targetMessage = messagesRef.current.find(
        (m) => m.id === message.id
      );
      if (!targetMessage) return;
      const pending = (targetMessage.metadata?.approvals ?? []).filter(
        (a) => a.status === "pending"
      );
      if (!pending.some((a) => a.id === approval.id)) return;

      const affectedIds =
        decision === "allow"
          ? pending
              .filter((a) => a.toolName === approval.toolName)
              .map((a) => a.id)
          : [approval.id];
      const remaining = pending.filter((a) => !affectedIds.includes(a.id));
      const expectStream = remaining.length === 0;

      answeringRef.current = true;
      setAnsweringApprovalId(approval.id);
      clearError();
      setSuppressError(false);
      cancelledResponseRef.current = false;
      streamMismatchRef.current = false;
      answerFailureMessageRef.current = null;

      const snapshot = cloneMessages(messagesRef.current);
      const markLocal = (status: ConversationApprovalDTO["status"]) => {
        setMessages((prev) =>
          prev.map((m) =>
            m.id !== message.id || !m.metadata
              ? m
              : {
                  ...m,
                  metadata: {
                    ...m.metadata,
                    approvals: (m.metadata.approvals ?? []).map((a) =>
                      affectedIds.includes(a.id)
                        ? {
                            ...a,
                            status,
                            answeredAt:
                              status === "executing"
                                ? new Date().toISOString()
                                : a.answeredAt,
                          }
                        : a
                    ),
                  },
                }
          )
        );
      };

      try {
        if (expectStream) {
          const optimistic: AssistantUIMessage = {
            ...cloneMessages([targetMessage])[0],
            metadata: {
              ...(targetMessage.metadata ?? {}),
              status: "streaming",
              approvals: (targetMessage.metadata?.approvals ?? []).map((a) =>
                affectedIds.includes(a.id)
                  ? {
                      ...a,
                      status: "executing" as const,
                      answeredAt: new Date().toISOString(),
                    }
                  : a
              ),
            },
          };
          requestKindRef.current = "answer";
          sendAcceptedRef.current = false;
          lostResponseAdoptedRef.current = false;
          setMessages((prev) => prev.filter((m) => m.id !== message.id));
          try {
            await sendMessage(optimistic, {
              body: {
                action: "answer",
                messageId: message.id,
                approvalId: approval.id,
                decision,
              },
            });
          } catch {
            // Failure/mismatch is handled below via the refs.
          }
          if (!sendAcceptedRef.current) {
            if (answerFailureMessageRef.current) {
              toast.error(answerFailureMessageRef.current);
            }
            setMessages(snapshot);
            await loadConversation(false);
            clearError();
          } else {
            await loadConversation(false);
          }
        } else {
          markLocal("executing");
          try {
            const res = await fetch("/api/chat", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                conversationId,
                action: "answer",
                messageId: message.id,
                approvalId: approval.id,
                decision,
              }),
            });
            const contentType = res.headers.get("content-type") ?? "";
            if (res.ok && contentType.includes("application/json")) {
              await res.json().catch(() => null);
              await loadConversation(false);
            } else if (res.ok) {
              // Another tab made this the last pending answer, so the server
              // started streaming instead of returning JSON.
              streamMismatchRef.current = true;
              try {
                await res.body?.cancel();
              } catch {
                /* ignore */
              }
              await loadConversation(false);
            } else {
              const json = await res.json().catch(() => null);
              const msg =
                json && typeof json.error === "string"
                  ? json.error
                  : "Failed to answer approval request";
              toast.error(msg);
              setMessages(snapshot);
              await loadConversation(false);
            }
          } catch {
            toast.error("Failed to answer approval request");
            setMessages(snapshot);
            await loadConversation(false);
          }
        }
      } finally {
        answeringRef.current = false;
        setAnsweringApprovalId(null);
      }
    },
    [
      conversationId,
      isBusy,
      clearError,
      setMessages,
      sendMessage,
      loadConversation,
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

  const restorePendingFromStop = useCallback(
    (pending: PendingChatRequestDTO) => {
      // Never overwrite a draft the user has already started typing.
      if (inputRef.current.trim().length > 0) return;

      if (pending.action === "send") {
        setInput(pending.text);
        const existingArticleIds = new Set(
          contextItemsRef.current
            .map((i) => i.articleId)
            .filter((id): id is string => Boolean(id))
        );
        for (const article of pending.attachArticles) {
          if (!existingArticleIds.has(article.id)) {
            attachPending(article, true);
          }
        }
        return;
      }

      if (pending.action === "edit" && pending.targetMessageId) {
        const currentMessages = messagesRef.current;
        const firstUserId =
          currentMessages.find((m) => m.role === "user")?.id ?? null;
        const ownedItems = contextItemsRef.current.filter((item) => {
          const ownerId = item.messageId ?? firstUserId;
          return ownerId === pending.targetMessageId;
        });
        savedDraftRef.current = { input: inputRef.current };
        setEditingMessageId(pending.targetMessageId);
        setEditSourceItems(ownedItems);
        setEditKeptIds(new Set(pending.keepContextItemIds));
        setEditNewAttachments(pending.attachArticles);
        setInput(pending.text);
      }
    },
    [attachPending]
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

  // Ask first when later turns or executed actions would be discarded.
  const requestAction = useCallback(
    (action: PendingConfirmAction) => {
      if (isBusy) return;
      const targetIndex = messages.findIndex((m) => m.id === action.messageId);
      const hasLaterTurn =
        targetIndex !== -1 &&
        messages.slice(targetIndex + 1).some((m) => m.role === "user");
      const discarded =
        targetIndex === -1
          ? []
          : action.kind === "regenerate"
            ? messages.slice(targetIndex)
            : messages.slice(targetIndex + 1);
      const discardedHasExecutedActions = discarded.some(
        (m) => m.metadata?.hasExecutedActions
      );
      if (hasLaterTurn || discardedHasExecutedActions) {
        setConfirmAction({ ...action, hasExecutedActions: discardedHasExecutedActions });
      } else {
        runAction(action);
      }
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
    const wasLocalPending = isLocalStreaming();
    const attempts = wasLocalPending ? STOP_RETRY_ATTEMPTS : 1;
    try {
      let failure: string | null = null;
      let pendingError: string | null = null;
      let wasCancelled = false;
      let cancelledPending: PendingChatRequestDTO | null = null;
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
            if (json.data.cancelled) {
              wasCancelled = true;
              cancelledPending =
                (json.data.pending as PendingChatRequestDTO | null) ?? null;
            } else if (isLocalStreaming()) {
              // The turn was saved even if its response never reached us.
              acceptSend();
            }
            break;
          } else {
            if (cancelledResponseRef.current) break;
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
      if (wasCancelled) {
        cancelledResponseRef.current = true;
        setSuppressError(true);
        setServerActivity(null);
        setManualCompacting(false);
        if (!wasLocalPending && cancelledPending) {
          restorePendingFromStop(cancelledPending);
        }
        stop();
        await loadConversation(false);
        return;
      }
      if (failure) toast.error(failure);
      stop();
      await loadConversation(false);
    } finally {
      setStopping(false);
    }
  }, [
    stopping,
    conversationId,
    stop,
    loadConversation,
    acceptSend,
    restorePendingFromStop,
  ]);

  // Escape stops a running generation or compaction when focus is inside the
  // assistant panel, without blurring fields, closing the mobile sheet, or
  // closing the article. An open @ mention or / command menu or meter popover
  // owns Escape first.
  useEffect(() => {
    if (!isBusy) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (menuOpenRef.current || popoverOpenRef.current) return;
      if (
        document.querySelector(
          '[data-slot="select-content"][data-open], [data-slot="combobox-content"][data-open]'
        )
      ) {
        return;
      }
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
  const reopenedPendingSend =
    status !== "submitted" &&
    serverActivity?.phase === "compacting" &&
    serverActivity.pending?.action === "send" &&
    !(
      messages.length > 0 &&
      messages[messages.length - 1].role === "user" &&
      getMessageText(messages[messages.length - 1]) ===
        serverActivity.pending.text
    )
      ? serverActivity.pending
      : null;
  const pickerReady = agentsLoaded && modelsLoaded && selectionReady && historyReady;
  const customStarters = isNew
    ? (selectedNewAgent?.starterPrompts ?? [])
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  const starterButtons =
    customStarters.length > 0
      ? customStarters.map((text) => ({ label: text, title: text, text }))
      : !presetCommandsLoaded
        ? []
        : presetCommands
            .slice(0, BLANK_PAGE_COMMAND_COUNT)
            .map((command) => ({
              label: command.name,
              title: command.prompt,
              text: command.prompt,
            }));
  const activeAgentDeleted =
    !isNew && Boolean(effectiveConversationAgent?.deleted);
  const deletedAgentName = effectiveConversationAgent?.previousName ?? null;
  const selectedPickerIcon = selectedNewAgent?.icon ?? READING_ASSISTANT_ICON;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Message list */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4">
        {activeAgentDeleted && (
          <div
            role="status"
            className="mb-3 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:text-amber-300"
          >
            <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
            <span>
              {deletedAgentName
                ? `The agent "${deletedAgentName}" was deleted. This conversation now uses the ${READING_ASSISTANT_NAME}.`
                : `This conversation's agent was deleted. It now uses the ${READING_ASSISTANT_NAME}.`}
            </span>
          </div>
        )}
        {messages.length === 0 && !reopenedPendingSend ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 px-2 text-center">
            {isNew && (
              <div className="w-full max-w-xs space-y-1 text-left">
                <label
                  htmlFor={`agent-picker-${conversationId}`}
                  className="text-[11px] font-medium text-muted-foreground"
                >
                  Agent
                </label>
                <div className="flex items-center gap-2">
                  <AgentIcon
                    name={selectedPickerIcon}
                    size={15}
                    className="shrink-0 text-primary"
                  />
                  {(() => {
                    const agentOptions = [
                      { value: "", label: READING_ASSISTANT_NAME },
                      ...agents.map((agent) => ({
                        value: agent.id,
                        label: agent.name,
                      })),
                    ];
                    return (
                      <Select
                        items={agentOptions}
                        value={newAgentId ?? ""}
                        disabled={!agentsLoaded}
                        onValueChange={(value) => {
                          if (value !== null) setNewAgentId(value || null);
                        }}
                      >
                        <SelectTrigger
                          id={`agent-picker-${conversationId}`}
                          aria-label="Agent"
                          size="sm"
                          className="h-8 min-w-0 flex-1 rounded-lg bg-background text-xs dark:bg-background dark:hover:bg-accent/50"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {agentOptions.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    );
                  })()}
                </div>
                {!agentsLoaded && (
                  <p className="text-[11px] text-muted-foreground">
                    Loading agents…
                  </p>
                )}
              </div>
            )}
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
            <div className="flex max-w-full flex-wrap justify-center gap-2">
              {starterButtons.map((starter, index) => (
                <button
                  key={`${index}-${starter.label.slice(0, 40)}`}
                  type="button"
                  title={starter.title}
                  disabled={isBusy || (isNew && !pickerReady)}
                  onClick={() => void handleSend(starter.text)}
                  className="max-w-full rounded-lg border border-border bg-card px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="line-clamp-2 break-words">{starter.label}</span>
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
                <Fragment key={msg.id}>
                  <MessageBubble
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
                    onAnswerApproval={
                      msg.role === "assistant"
                        ? (approval, decision) =>
                            void handleAnswerApproval(msg, approval, decision)
                        : undefined
                    }
                    approvalDisabled={
                      isBusy || answeringApprovalId !== null
                    }
                    answeringApprovalId={answeringApprovalId}
                  />
                  {compaction && compaction.throughMessageId === msg.id && (
                    <CompactionDivider compaction={compaction} />
                  )}
                </Fragment>
              );
            })}
            {reopenedPendingSend && (
              <div className="flex flex-col items-end gap-1">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-primary/80 px-3.5 py-2 text-[13px] leading-relaxed text-primary-foreground">
                  {reopenedPendingSend.text}
                </div>
                {reopenedPendingSend.attachArticles.length > 0 && (
                  <div className="flex max-w-[92%] flex-wrap justify-end gap-1">
                    {reopenedPendingSend.attachArticles.map((article) => (
                      <span
                        key={article.id}
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-[11px] text-foreground"
                        title={article.title}
                      >
                        <Paperclip
                          size={11}
                          className="shrink-0 text-primary"
                          aria-hidden
                        />
                        <span className="truncate">{article.title}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
            {isCompacting ? (
              <div
                className="flex items-center gap-2 px-1 text-xs text-muted-foreground"
                role="status"
              >
                <Loader2 size={13} className="animate-spin text-primary" aria-hidden />
                Compacting…
              </div>
            ) : (
              (status === "submitted" || (dbStreaming && status !== "streaming")) && (
                <div
                  className="flex items-center gap-2 px-1 text-xs text-muted-foreground"
                  role="status"
                >
                  <Loader2 size={13} className="animate-spin text-primary" aria-hidden />
                  Generating…
                </div>
              )
            )}
            {error && !suppressError && (
              <div className="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{chatErrorText(error)}</span>
              </div>
            )}
            <div ref={scrollEndRef} />
          </div>
        )}
      </div>

      {/* Input area */}
      <div className="border-t border-border bg-background p-3">
        {selectedModel && !selectedModel.supportsTools && (
          <p className="mb-2 flex items-center gap-1.5 rounded-md bg-muted/60 px-2.5 py-1 text-[11px] text-muted-foreground">
            <AlertTriangle size={11} className="shrink-0" aria-hidden />
            This model does not support tools — chat only.
          </p>
        )}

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

        {pendingApprovalCount > 0 && (
          <p className="mb-2 rounded-md bg-amber-500/10 px-2.5 py-1 text-[11px] leading-snug text-amber-700 dark:text-amber-400">
            Sending a message will reject the pending approval requests.
          </p>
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
                <ModelPicker
                  aria-label="Model"
                  size="compact"
                  providers={chatModels?.providers ?? []}
                  value={selectedModel.id}
                  onValueChange={handleModelChange}
                  className="flex-1"
                />
                {effortOptions.length > 0 && (() => {
                  const composerEffortOptions = effortOptions.map((eff) => ({
                    value: eff,
                    label: effortLabel(eff, selectedModel.reasoningStyle),
                  }));
                  return (
                    <Select
                      items={composerEffortOptions}
                      value={selectedEffort ?? ""}
                      onValueChange={(value) => {
                        if (value !== null) handleEffortChange(value as EffortLevel);
                      }}
                    >
                      <SelectTrigger
                        aria-label="Reasoning effort"
                        size="sm"
                        className="w-auto max-w-full shrink-0 bg-background px-2 text-[11px] dark:bg-background dark:hover:bg-accent/50"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {composerEffortOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  );
                })()}
                {meterEstimate && (
                  <ContextUsageMeter
                    estimate={meterEstimate}
                    canCompact={canCompact}
                    isBusy={isBusy}
                    isEditing={isEditing}
                    waitingForApproval={hasWaitingApproval}
                    compacting={isCompacting}
                    open={popoverOpen}
                    onOpenChange={handlePopoverOpenChange}
                    onCompactNow={() => void handleCompactNow()}
                  />
                )}
              </div>
            )
          }
          editing={isEditing}
          onCancelEdit={finishEdit}
          attachedArticleIds={attachedArticleIds}
          currentArticle={currentArticle}
          onAttachArticle={handleAttachArticle}
          presetCommands={presetCommands}
          presetCommandsLoaded={presetCommandsLoaded}
          onSubmit={(text) => {
            if (!editingMessageId) void handleSend(text);
            else if (text.trim()) {
              requestAction({ kind: "edit", messageId: editingMessageId, text });
            }
          }}
          onStop={handleStop}
          isBusy={isBusy}
          stopping={stopping}
          onMenuOpenChange={handleMenuOpenChange}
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
          (confirmAction?.kind === "edit"
            ? "Saving this edit will permanently remove all later messages and their attached articles from this conversation."
            : "Regenerating this reply will permanently remove this reply and any later messages and their attached articles from this conversation.") +
          (confirmAction?.hasExecutedActions
            ? " Actions already performed on your library will stay."
            : "")
        }
        confirmLabel={confirmAction?.kind === "edit" ? "Save and resend" : "Regenerate"}
        variant="danger"
        onCancel={() => setConfirmAction(null)}
        onConfirm={handleConfirmAction}
      />
    </div>
  );
}
