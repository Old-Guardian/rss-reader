import { NextRequest, NextResponse } from "next/server";
import {
  createUIMessageStreamResponse,
  generateId,
  isStepCount,
  streamText,
  toUIMessageStream,
  type TextStreamPart,
  type ToolSet,
} from "ai";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { AIModelNotFoundError, resolveChatModel } from "@/lib/ai/registry";
import {
  beginActiveCompaction,
  finishActiveCompaction,
  registerActiveGeneration,
  unregisterActiveGeneration,
  type PendingChatRequest,
} from "@/lib/ai/conversation/active";
import {
  MAX_TOOL_STEPS,
  estimateNextRequestTokens,
  estimateTokens,
  planCompactionRange,
  selectEffectiveCompaction,
  type BudgetMessage,
  type StoredMessagePart,
  type StoredProviderMetadata,
} from "@/lib/ai/conversation/budget";
import { runCompaction, type CompactionResult } from "@/lib/ai/conversation/compaction";
import { prepareArticleSnapshots } from "@/lib/ai/conversation/snapshot";
import {
  buildConversationInstructions,
  buildConversationMessages,
  estimateModelMessagesTokens,
  extractTextFromParts,
  type ContextItemInput,
  type HistoryMessageInput,
} from "@/lib/ai/conversation/prompt";
import {
  MIN_READ_ARTICLE_TOKENS,
  createStepToolBudget,
  safeToolError,
} from "@/lib/ai/tools/helpers";
import { buildToolSet } from "@/lib/ai/tools/registry";
import {
  generateConversationTitle,
  setFallbackConversationTitle,
} from "@/lib/ai/conversation/title";

const MAX_USER_CHARS = 20_000;
const MAX_ARTICLES_PER_MESSAGE = 10;
// Tool definitions are sent with every step but are not part of the messages.
const TOOL_SCHEMA_TOKENS = 1_000;
const STALE_STREAMING_MS = 10 * 60 * 1000;

class ConversationDeletedError extends Error {
  constructor() {
    super("Conversation deleted");
    this.name = "ConversationDeletedError";
  }
}

const userMessagePartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});

const userMessageSchema = z.object({
  id: z.string().trim().min(1).max(128),
  role: z.literal("user"),
  parts: z.array(userMessagePartSchema).min(1),
});

const requestBaseSchema = z.object({
  conversationId: z.string().trim().min(1).max(128),
  modelId: z.string().trim().min(1).max(128).optional(),
  effort: z.enum(["off", "low", "medium", "high"]).optional(),
});

const sendRequestSchema = requestBaseSchema.extend({
  action: z.literal("send"),
  message: userMessageSchema,
  attachArticleIds: z
    .array(z.string().trim().min(1))
    .max(MAX_ARTICLES_PER_MESSAGE)
    .optional(),
});

const editRequestSchema = requestBaseSchema.extend({
  action: z.literal("edit"),
  messageId: z.string().trim().min(1).max(128),
  message: userMessageSchema,
  // Not capped here: a message from before items had an owner can hold more
  // than the limit, which only applies when adding articles.
  keepContextItemIds: z.array(z.string().trim().min(1)).max(1000),
  attachArticleIds: z
    .array(z.string().trim().min(1))
    .max(MAX_ARTICLES_PER_MESSAGE)
    .optional(),
});

const regenerateRequestSchema = requestBaseSchema.extend({
  action: z.literal("regenerate"),
  messageId: z.string().trim().min(1).max(128),
});

const parsedChatRequestSchema = z.discriminatedUnion("action", [
  sendRequestSchema,
  editRequestSchema,
  regenerateRequestSchema,
]);

// Plain sends from older clients omit `action`; default it so today's body stays valid.
const chatRequestSchema = z.preprocess((raw) => {
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    !("action" in raw)
  ) {
    return { ...(raw as Record<string, unknown>), action: "send" };
  }
  return raw;
}, parsedChatRequestSchema);

interface LoopState {
  toolStepLimitReached: boolean;
  budgetLimitReached: boolean;
}

interface PersistedAccumulator {
  parts: StoredMessagePart[];
  inputTokens: number | null;
  lastStepInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  sawAbort: boolean;
  errorMessage: string | null;
}

function mergeMetadata(
  existing: StoredProviderMetadata | undefined,
  incoming: unknown
): StoredProviderMetadata | undefined {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    return existing;
  }
  let sanitized: StoredProviderMetadata | null = null;
  try {
    sanitized = JSON.parse(JSON.stringify(incoming)) as StoredProviderMetadata;
  } catch {
    return existing;
  }
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return existing;
  }
  const merged: StoredProviderMetadata = existing ? { ...existing } : {};
  for (const [providerKey, val] of Object.entries(sanitized)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      merged[providerKey] = {
        ...(merged[providerKey] ?? {}),
        ...(val as Record<string, unknown>),
      };
    }
  }
  return Object.keys(merged).length > 0 ? merged : existing;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

async function consumeAndPersist(opts: {
  stream: ReadableStream<TextStreamPart<ToolSet>>;
  conversationId: string;
  userId: string;
  assistantMessageId: string;
  userText: string;
  isFirstTurn: boolean;
  controller: AbortController;
  loopState: LoopState;
  priorToolSteps?: number;
}): Promise<void> {
  const acc: PersistedAccumulator = {
    parts: [],
    inputTokens: null,
    lastStepInputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    sawAbort: false,
    errorMessage: null,
  };

  let activeReasoningIndex = -1;
  let activeTextIndex = -1;
  let currentToolStepIndex = opts.priorToolSteps ?? 0;
  let sawToolCallInStep = false;
  const seenToolResultIds = new Set<string>();
  const toolStepByCallId = new Map<string, number>();

  const reader = opts.stream.getReader();
  try {
    while (true) {
      const { done, value: part } = await reader.read();
      if (done) break;

      if (part.type === "reasoning-start") {
        const meta = mergeMetadata(undefined, part.providerMetadata);
        activeReasoningIndex =
          acc.parts.push({
            type: "reasoning",
            text: "",
            ...(meta ? { providerMetadata: meta } : {}),
          }) - 1;
      } else if (part.type === "reasoning-delta") {
        if (activeReasoningIndex < 0) {
          activeReasoningIndex =
            acc.parts.push({ type: "reasoning", text: "" }) - 1;
        }
        const target = acc.parts[activeReasoningIndex];
        if (target && target.type === "reasoning") {
          target.text += part.text;
          const meta = mergeMetadata(
            target.providerMetadata,
            part.providerMetadata
          );
          if (meta) target.providerMetadata = meta;
        }
      } else if (part.type === "reasoning-end") {
        if (activeReasoningIndex >= 0) {
          const target = acc.parts[activeReasoningIndex];
          if (target && target.type === "reasoning") {
            const meta = mergeMetadata(
              target.providerMetadata,
              part.providerMetadata
            );
            if (meta) target.providerMetadata = meta;
          }
        }
        activeReasoningIndex = -1;
      } else if (part.type === "text-start") {
        const meta = mergeMetadata(undefined, part.providerMetadata);
        activeTextIndex =
          acc.parts.push({
            type: "text",
            text: "",
            ...(meta ? { providerMetadata: meta } : {}),
          }) - 1;
      } else if (part.type === "text-delta") {
        if (activeTextIndex < 0) {
          activeTextIndex = acc.parts.push({ type: "text", text: "" }) - 1;
        }
        const target = acc.parts[activeTextIndex];
        if (target && target.type === "text") {
          target.text += part.text;
          const meta = mergeMetadata(
            target.providerMetadata,
            part.providerMetadata
          );
          if (meta) target.providerMetadata = meta;
        }
      } else if (part.type === "text-end") {
        if (activeTextIndex >= 0) {
          const target = acc.parts[activeTextIndex];
          if (target && target.type === "text") {
            const meta = mergeMetadata(
              target.providerMetadata,
              part.providerMetadata
            );
            if (meta) target.providerMetadata = meta;
          }
        }
        activeTextIndex = -1;
      } else if (part.type === "tool-call") {
        sawToolCallInStep = true;
        toolStepByCallId.set(part.toolCallId, currentToolStepIndex);
        const meta = mergeMetadata(undefined, part.providerMetadata);
        acc.parts.push({
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: sanitizeJsonValue(part.input),
          stepIndex: currentToolStepIndex,
          ...(meta ? { providerMetadata: meta } : {}),
        });
      } else if (part.type === "tool-result") {
        if (!seenToolResultIds.has(part.toolCallId)) {
          seenToolResultIds.add(part.toolCallId);
          acc.parts.push({
            type: "tool-result",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: sanitizeJsonValue(part.output),
            stepIndex:
              toolStepByCallId.get(part.toolCallId) ?? currentToolStepIndex,
          });
        }
      } else if (part.type === "tool-error") {
        if (!seenToolResultIds.has(part.toolCallId)) {
          seenToolResultIds.add(part.toolCallId);
          acc.parts.push({
            type: "tool-result",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            isError: true,
            errorText: safeToolError(part.error, "Tool execution failed."),
            stepIndex:
              toolStepByCallId.get(part.toolCallId) ?? currentToolStepIndex,
          });
        }
      } else if (part.type === "finish-step") {
        if (typeof part.usage?.inputTokens === "number") {
          acc.lastStepInputTokens = part.usage.inputTokens;
        }
        if (sawToolCallInStep) {
          currentToolStepIndex++;
          sawToolCallInStep = false;
        }
      } else if (part.type === "finish") {
        acc.inputTokens = part.totalUsage?.inputTokens ?? null;
        acc.outputTokens = part.totalUsage?.outputTokens ?? null;
        acc.reasoningTokens =
          part.totalUsage?.outputTokenDetails?.reasoningTokens ?? null;
      } else if (part.type === "abort") {
        acc.sawAbort = true;
      } else if (part.type === "error") {
        acc.errorMessage =
          part.error instanceof Error
            ? part.error.message
            : String(part.error || "Generation failed");
      }
    }
  } catch (err) {
    if (opts.controller.signal.aborted) {
      acc.sawAbort = true;
    } else {
      acc.errorMessage =
        err instanceof Error ? err.message : "Generation stream failed";
    }
  } finally {
    reader.releaseLock();
  }

  const finalStatus =
    acc.sawAbort || opts.controller.signal.aborted
      ? "stopped"
      : acc.errorMessage
        ? "error"
        : "complete";

  // Keep reasoning parts that have providerMetadata even when text is empty
  // (e.g. Anthropic `redacted_thinking`), and keep all tool-call/result parts.
  const nonEmptyParts = acc.parts.filter((p) => {
    if (p.type === "text") return p.text.length > 0;
    if (p.type === "reasoning") {
      return p.text.length > 0 || Boolean(p.providerMetadata);
    }
    return true;
  });

  const assistantText = nonEmptyParts
    .filter((p): p is Extract<StoredMessagePart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");

  try {
    await prisma.$transaction([
      prisma.conversationMessage.update({
        where: { id: opts.assistantMessageId },
        data: {
          parts: nonEmptyParts as unknown as Prisma.InputJsonValue,
          status: finalStatus,
          error: finalStatus === "error" ? acc.errorMessage : null,
          inputTokens: acc.inputTokens,
          lastStepInputTokens: acc.lastStepInputTokens ?? acc.inputTokens,
          outputTokens: acc.outputTokens,
          reasoningTokens: acc.reasoningTokens,
          toolStepLimitReached: opts.loopState.toolStepLimitReached,
          budgetLimitReached: opts.loopState.budgetLimitReached,
        },
      }),
      prisma.conversation.update({
        where: { id: opts.conversationId },
        data: { lastMessageAt: new Date() },
      }),
    ]);
  } catch (err) {
    console.error("[Chat] Failed to persist assistant message:", err);
  } finally {
    unregisterActiveGeneration(opts.conversationId, opts.controller);
  }

  // D17: generate a title asynchronously after the first completed turn; a
  // stopped or failed first turn falls back to the first user message.
  if (opts.isFirstTurn) {
    if (finalStatus === "complete") {
      void generateConversationTitle(
        opts.userId,
        opts.conversationId,
        opts.userText,
        assistantText
      );
    } else {
      void setFallbackConversationTitle(opts.userId, opts.conversationId, opts.userText);
    }
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;

  const rl = await checkRateLimit(`ai:chat:${userId}`, 30, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Try again later." },
      { status: 429, headers: rateLimitHeaders(rl, 30) }
    );
  }

  let body: z.infer<typeof parsedChatRequestSchema>;
  try {
    const raw = await req.json();
    body = chatRequestSchema.parse(raw) as z.infer<typeof parsedChatRequestSchema>;
  } catch (err) {
    const message =
      err instanceof z.ZodError ? err.issues[0].message : "Invalid request body";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  let userText: string | null = null;
  if (body.action === "send" || body.action === "edit") {
    userText = body.message.parts.map((p) => p.text).join("").trim();
    if (!userText) {
      return NextResponse.json({ error: "Message cannot be empty" }, { status: 400 });
    }
    if (userText.length > MAX_USER_CHARS) {
      return NextResponse.json(
        { error: `Message exceeds ${MAX_USER_CHARS} character limit` },
        { status: 400 }
      );
    }
  }

  // Verify ownership (do not create yet; resolve the model before any writes)
  const existingConv = await prisma.conversation.findUnique({
    where: { id: body.conversationId },
    select: { id: true, userId: true, title: true },
  });
  if (existingConv && existingConv.userId !== userId) {
    return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  }
  if (body.action !== "send" && !existingConv) {
    return NextResponse.json({ error: "Message not found" }, { status: 404 });
  }

  // Enforce one active generation/compaction per conversation (I5)
  const controller = registerActiveGeneration(body.conversationId);
  if (!controller) {
    return NextResponse.json(
      { error: "A response is already being generated for this conversation" },
      { status: 409 }
    );
  }

  let generationStarted = false;

  try {
    // Read current history, items, and compactions first so invalid
    // edit/regenerate targets fail with a 4xx before model resolution and writes.
    const [existingMessages, existingContextItems, existingCompactions] =
      await Promise.all([
        prisma.conversationMessage.findMany({
          where: { conversationId: body.conversationId },
          orderBy: { seq: "asc" },
          select: {
            id: true,
            seq: true,
            role: true,
            parts: true,
            status: true,
            modelId: true,
            inputTokens: true,
            lastStepInputTokens: true,
            omittedTurns: true,
            truncatedItemIds: true,
            createdAt: true,
          },
        }),
        prisma.conversationContextItem.findMany({
          where: { conversationId: body.conversationId },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            messageId: true,
            articleId: true,
            kind: true,
            title: true,
            url: true,
            sourceName: true,
            content: true,
            estimatedTokens: true,
            createdAt: true,
          },
        }),
        prisma.conversationCompaction.findMany({
          where: { conversationId: body.conversationId },
          select: {
            id: true,
            throughMessageId: true,
            summary: true,
            createdAt: true,
            throughMessage: { select: { seq: true } },
          },
        }),
      ]);

    type LoadedMessage = (typeof existingMessages)[number];
    type LoadedContextItem = (typeof existingContextItems)[number];

    const firstExistingUserId =
      existingMessages.find((m) => m.role === "user")?.id ?? null;

    let targetMessage: LoadedMessage | null = null;
    let precedingUserMessage: LoadedMessage | null = null;

    if (body.action === "edit") {
      if (body.message.id !== body.messageId) {
        return NextResponse.json(
          { error: "Message id does not match the edited message" },
          { status: 400 }
        );
      }
      targetMessage = existingMessages.find((m) => m.id === body.messageId) ?? null;
      if (!targetMessage) {
        return NextResponse.json({ error: "Message not found" }, { status: 404 });
      }
      if (targetMessage.role !== "user") {
        return NextResponse.json(
          { error: "Only user messages can be edited" },
          { status: 400 }
        );
      }
    } else if (body.action === "regenerate") {
      targetMessage = existingMessages.find((m) => m.id === body.messageId) ?? null;
      if (!targetMessage) {
        return NextResponse.json({ error: "Message not found" }, { status: 404 });
      }
      if (targetMessage.role !== "assistant") {
        return NextResponse.json(
          { error: "Only assistant messages can be regenerated" },
          { status: 400 }
        );
      }
      precedingUserMessage =
        [...existingMessages]
          .reverse()
          .find((m) => m.role === "user" && m.seq < targetMessage!.seq) ?? null;
      if (!precedingUserMessage) {
        return NextResponse.json(
          { error: "No preceding user message to regenerate" },
          { status: 400 }
        );
      }
    } else if (existingMessages.some((m) => m.id === body.message.id)) {
      return NextResponse.json({ error: "Message already exists" }, { status: 409 });
    }

    // Resolve the selected model (or the "chat" task default) before writes (I14)
    let resolved;
    try {
      resolved = await resolveChatModel(userId, {
        modelId: body.modelId,
        effort: body.effort,
      });
    } catch (err) {
      if (err instanceof AIModelNotFoundError) {
        return NextResponse.json({ error: "Model not found" }, { status: 404 });
      }
      const msg = err instanceof Error ? err.message : "Failed to load AI model";
      return NextResponse.json({ error: msg }, { status: 503 });
    }

    if (!resolved) {
      return NextResponse.json(
        { error: "No AI model configured. Add a provider and model in Settings → AI." },
        { status: 503 }
      );
    }

    const attachArticleIds =
      body.action === "send" || body.action === "edit"
        ? body.attachArticleIds ?? []
        : [];

    const [preparedSnapshots, aiSettings] = await Promise.all([
      attachArticleIds.length > 0
        ? prepareArticleSnapshots(userId, attachArticleIds)
        : Promise.resolve([]),
      prisma.aISettings.findUnique({
        where: { userId },
        select: { language: true },
      }),
    ]);

    const ownerIdOf = (item: LoadedContextItem): string | null =>
      item.messageId ?? firstExistingUserId;

    let remainingExistingItems: LoadedContextItem[];
    let deleteContextItemIds: string[] = [];
    let keptTargetItems: LoadedContextItem[] = [];
    let keptContextItemIds = new Set<string>();
    let baseHistoryMessages: LoadedMessage[];
    let compactableSourceMessages: LoadedMessage[];
    let compactionBeforeSeq: number;
    let trailingMessages: HistoryMessageInput[];
    let snapshotOwnerMessageId: string | null = null;
    let structuralFirstTurn: boolean;
    let titleUserText: string;
    let newUserSeq: number | null = null;
    let assistantSeq: number;

    if (body.action === "send") {
      remainingExistingItems = existingContextItems;
      const lastSeq = existingMessages.at(-1)?.seq ?? 0;
      newUserSeq = lastSeq + 1;
      assistantSeq = lastSeq + 2;
      baseHistoryMessages = existingMessages;
      compactableSourceMessages = existingMessages;
      compactionBeforeSeq = newUserSeq;
      trailingMessages = [{ role: "user", parts: body.message.parts }];
      snapshotOwnerMessageId = body.message.id;
      structuralFirstTurn = existingMessages.length === 0;
      titleUserText = userText ?? "";
    } else if (body.action === "edit") {
      const target = targetMessage!;
      const earlierMessages = existingMessages.filter((m) => m.seq < target.seq);
      const isOwnerTarget = (item: LoadedContextItem) =>
        item.messageId === target.id ||
        (item.messageId === null && target.id === firstExistingUserId);

      const targetOwnedItems = existingContextItems.filter(isOwnerTarget);
      keptContextItemIds = new Set(body.keepContextItemIds);
      const targetOwnedIds = new Set(targetOwnedItems.map((i) => i.id));
      if ([...keptContextItemIds].some((id) => !targetOwnedIds.has(id))) {
        return NextResponse.json(
          { error: "Context items must belong to the edited message" },
          { status: 400 }
        );
      }
      keptTargetItems = targetOwnedItems.filter((i) => keptContextItemIds.has(i.id));
      deleteContextItemIds = targetOwnedItems
        .filter((i) => !keptContextItemIds.has(i.id))
        .map((i) => i.id);

      remainingExistingItems = existingContextItems.filter((item) => {
        if (isOwnerTarget(item)) return keptContextItemIds.has(item.id);
        const ownerId = ownerIdOf(item);
        if (!ownerId) return false;
        const owner = existingMessages.find((m) => m.id === ownerId);
        return Boolean(owner && owner.seq < target.seq);
      });

      baseHistoryMessages = earlierMessages;
      compactableSourceMessages = earlierMessages;
      compactionBeforeSeq = target.seq;
      trailingMessages = [{ role: "user", parts: body.message.parts }];
      snapshotOwnerMessageId = target.id;
      structuralFirstTurn = !earlierMessages.some((m) => m.role === "assistant");
      titleUserText = userText ?? "";
      assistantSeq = target.seq + 1;
    } else {
      const target = targetMessage!;
      const earlierMessages = existingMessages.filter((m) => m.seq < target.seq);
      remainingExistingItems = existingContextItems.filter((item) => {
        const ownerId = ownerIdOf(item);
        if (!ownerId) return false;
        const owner = existingMessages.find((m) => m.id === ownerId);
        return Boolean(owner && owner.seq < target.seq);
      });
      baseHistoryMessages = earlierMessages;
      // Never compact the user message currently being answered.
      compactableSourceMessages = existingMessages.filter(
        (m) => m.seq < precedingUserMessage!.seq
      );
      compactionBeforeSeq = precedingUserMessage!.seq;
      trailingMessages = [];
      snapshotOwnerMessageId = null;
      structuralFirstTurn = !earlierMessages.some((m) => m.role === "assistant");
      titleUserText = extractTextFromParts(precedingUserMessage!.parts).trim();
      const lastRemainingSeq = earlierMessages.at(-1)?.seq ?? 0;
      assistantSeq = lastRemainingSeq + 1;
    }

    const remainingArticleIds = new Set(
      remainingExistingItems
        .map((i) => i.articleId)
        .filter((id): id is string => Boolean(id))
    );
    const newSnapshots = preparedSnapshots
      .filter((s) => !remainingArticleIds.has(s.articleId))
      .map((s) => ({ id: generateId(), ...s }));

    if (body.action === "edit") {
      if (
        newSnapshots.length > 0 &&
        keptTargetItems.length + newSnapshots.length > MAX_ARTICLES_PER_MESSAGE
      ) {
        return NextResponse.json(
          {
            error: `A message can attach at most ${MAX_ARTICLES_PER_MESSAGE} articles`,
          },
          { status: 400 }
        );
      }
    }

    const language = aiSettings?.language || "en";
    const toolsEnabled = Boolean(resolved.record.supportsTools);
    const instructions = buildConversationInstructions(language, new Date(), {
      toolsEnabled,
    });

    const effectiveCompaction = selectEffectiveCompaction(
      existingCompactions.map((c) => ({
        id: c.id,
        throughMessageId: c.throughMessageId,
        throughSeq: c.throughMessage.seq,
        summary: c.summary,
        createdAt: c.createdAt,
      })),
      compactionBeforeSeq
    );

    const budgetMessages: BudgetMessage[] = existingMessages.map((m) => ({
      ...m,
      role: m.role as "user" | "assistant",
    }));

    const estimate = estimateNextRequestTokens({
      model: {
        contextLength: resolved.record.contextLength,
        maxOutput: resolved.record.maxOutput,
        providerKind: resolved.effectiveKind,
        effort: resolved.effort,
      },
      selectedModelId: resolved.record.id,
      instructions,
      messages: budgetMessages,
      contextItems: existingContextItems.map((i) => ({
        id: i.id,
        messageId: i.messageId,
        estimatedTokens: i.estimatedTokens ?? estimateTokens(i.content),
      })),
      pendingItems: newSnapshots.map((s) => ({
        id: s.id,
        estimatedTokens: s.estimatedTokens,
      })),
      effectiveCompaction,
      draftText: body.action === "regenerate" ? "" : userText ?? "",
      mode: body.action,
      targetMessageId: body.action === "send" ? null : body.messageId,
      editKeptItemIds: body.action === "edit" ? keptContextItemIds : null,
    });

    const compactionPlan = planCompactionRange({
      messages: compactableSourceMessages.map((m) => ({
        ...m,
        role: m.role as "user" | "assistant",
      })),
      effectiveCompaction,
      contextLength: resolved.record.contextLength,
    });

    let newCompaction: (CompactionResult & {
      throughMessageId: string;
      throughSeq: number;
    }) | null = null;

    if (estimate.willCompact && compactionPlan.canCompact && compactionPlan.throughMessageId && compactionPlan.throughSeq !== null) {
      const pendingRequest: PendingChatRequest = {
        action: body.action,
        targetMessageId: body.action === "send" ? null : body.messageId,
        text: body.action === "regenerate" ? "" : userText ?? "",
        attachArticles: newSnapshots.map((s) => ({
          id: s.articleId,
          title: s.title,
          url: s.url,
          sourceName: s.sourceName,
          estimatedTokens: s.estimatedTokens,
        })),
        keepContextItemIds: body.action === "edit" ? body.keepContextItemIds : [],
      };

      const enteredCompacting = beginActiveCompaction(
        body.conversationId,
        controller,
        pendingRequest
      );
      if (!enteredCompacting) {
        return NextResponse.json(
          { error: "Compaction cancelled", code: "compaction_cancelled" },
          { status: 409 }
        );
      }

      const lastEligibleAssistant = [...compactableSourceMessages]
        .reverse()
        .find((m) => m.role === "assistant");

      try {
        const result = await runCompaction({
          userId,
          selectedModelId: resolved.record.id,
          selectedContextLength: resolved.record.contextLength,
          lastReplyModelId: lastEligibleAssistant?.modelId ?? null,
          previousSummary: effectiveCompaction?.summary ?? null,
          messages: compactionPlan.compactableMessages,
          signal: controller.signal,
        });
        newCompaction = {
          ...result,
          throughMessageId: compactionPlan.throughMessageId,
          throughSeq: compactionPlan.throughSeq,
        };
      } catch (err) {
        if (!controller.signal.aborted) {
          console.error(
            "[Chat] Automatic compaction failed, falling back to omitting older turns:",
            err
          );
        }
      }

      // Synchronously check abort and switch back to "generating" right before
      // the DB transaction so a stop is either a clean cancel or a normal
      // stopped reply.
      const proceedToGenerate = finishActiveCompaction(
        body.conversationId,
        controller
      );
      if (!proceedToGenerate) {
        return NextResponse.json(
          { error: "Compaction cancelled", code: "compaction_cancelled" },
          { status: 409 }
        );
      }
    }

    const appliedSummary = newCompaction?.summary ?? effectiveCompaction?.summary ?? null;
    const appliedThroughSeq = newCompaction?.throughSeq ?? effectiveCompaction?.throughSeq ?? -Infinity;

    const historyForPrompt: HistoryMessageInput[] = [
      ...baseHistoryMessages
        .filter((m) => m.seq > appliedThroughSeq)
        .map((m) => ({
          role: m.role as "user" | "assistant",
          parts: m.parts,
          modelId: m.modelId,
        })),
      ...trailingMessages,
    ];

    const contextItemsForPrompt: ContextItemInput[] = [
      ...remainingExistingItems.map((i) => ({
        id: i.id,
        title: i.title,
        url: i.url,
        sourceName: i.sourceName,
        content: i.content,
      })),
      ...newSnapshots.map((i) => ({
        id: i.id,
        title: i.title,
        url: i.url,
        sourceName: i.sourceName,
        content: i.content,
      })),
    ];

    const {
      messages,
      omittedTurns,
      truncatedItemIds,
      maxOutputTokens,
      compactionThreshold,
    } = buildConversationMessages({
      contextItems: contextItemsForPrompt,
      summary: appliedSummary,
      history: historyForPrompt,
      contextLength: resolved.record.contextLength,
      maxOutput: resolved.record.maxOutput,
      providerKind: resolved.effectiveKind,
      effort: resolved.effort,
      instructions,
      supportsTools: toolsEnabled,
      fits: !estimate.willCompact,
    });

    // Skip title generation when an existing title (including a rename) is present.
    const isFirstTurn = structuralFirstTurn && !existingConv?.title;

    const assistantMessageId = generateId();
    const now = new Date();

    // All writes happen in one transaction after the model is resolved,
    // compaction finishes, and the prompt is built; any earlier failure leaves
    // existing history untouched.
    await prisma.$transaction(async (tx) => {
      if (!existingConv) {
        await tx.conversation.create({
          data: { id: body.conversationId, userId, lastMessageAt: now },
        });
      } else {
        const stillExists = await tx.conversation.findUnique({
          where: { id: body.conversationId },
          select: { id: true },
        });
        if (!stillExists) {
          throw new ConversationDeletedError();
        }
      }

      // Expire any stale "streaming" placeholders older than 10 minutes (I6)
      await tx.conversationMessage.updateMany({
        where: {
          conversationId: body.conversationId,
          status: "streaming",
          createdAt: { lt: new Date(Date.now() - STALE_STREAMING_MS) },
        },
        data: { status: "error", error: "Generation timed out" },
      });

      if (body.action === "edit") {
        // Explicit delete because targetMessage is updated in place rather than
        // deleted, so cascade alone would not remove compactions ending on it.
        await tx.conversationCompaction.deleteMany({
          where: {
            conversationId: body.conversationId,
            throughMessage: { seq: { gte: targetMessage!.seq } },
          },
        });
        await tx.conversationMessage.deleteMany({
          where: {
            conversationId: body.conversationId,
            seq: { gt: targetMessage!.seq },
          },
        });
        if (deleteContextItemIds.length > 0) {
          await tx.conversationContextItem.deleteMany({
            where: {
              conversationId: body.conversationId,
              id: { in: deleteContextItemIds },
            },
          });
        }
        await tx.conversationMessage.update({
          where: { id: targetMessage!.id },
          data: { parts: body.message.parts, status: "complete", error: null },
        });
      } else if (body.action === "regenerate") {
        await tx.conversationCompaction.deleteMany({
          where: {
            conversationId: body.conversationId,
            throughMessage: { seq: { gte: targetMessage!.seq } },
          },
        });
        await tx.conversationMessage.deleteMany({
          where: {
            conversationId: body.conversationId,
            seq: { gte: targetMessage!.seq },
          },
        });
      } else {
        await tx.conversationMessage.create({
          data: {
            id: body.message.id,
            conversationId: body.conversationId,
            seq: newUserSeq!,
            role: "user",
            parts: body.message.parts,
            status: "complete",
          },
        });
      }

      if (newCompaction) {
        await tx.conversationCompaction.create({
          data: {
            conversationId: body.conversationId,
            throughMessageId: newCompaction.throughMessageId,
            summary: newCompaction.summary,
            modelId: newCompaction.modelId,
            modelLabel: newCompaction.modelLabel,
            effort: newCompaction.effort,
            inputTokens: newCompaction.inputTokens,
            outputTokens: newCompaction.outputTokens,
            reasoningTokens: newCompaction.reasoningTokens,
            createdAt: now,
          },
        });
      }

      // Any items still unowned are claimed by the conversation's first user message.
      if (body.action !== "regenerate") {
        const firstUserMessageId =
          body.action === "send"
            ? firstExistingUserId ?? body.message.id
            : firstExistingUserId ?? targetMessage!.id;
        await tx.conversationContextItem.updateMany({
          where: { conversationId: body.conversationId, messageId: null },
          data: { messageId: firstUserMessageId },
        });
      }

      if (newSnapshots.length > 0) {
        await tx.conversationContextItem.createMany({
          data: newSnapshots.map((s) => ({
            id: s.id,
            conversationId: body.conversationId,
            messageId: snapshotOwnerMessageId,
            kind: "article",
            articleId: s.articleId,
            title: s.title,
            url: s.url,
            sourceName: s.sourceName,
            content: s.content,
            estimatedTokens: s.estimatedTokens,
          })),
        });
      }

      await tx.conversationMessage.create({
        data: {
          id: assistantMessageId,
          conversationId: body.conversationId,
          seq: assistantSeq,
          role: "assistant",
          parts: [],
          status: "streaming",
          modelId: resolved.record.id,
          modelLabel: resolved.label,
          effort: resolved.effort,
          omittedTurns,
          truncatedItemIds,
          createdAt: now,
        },
      });

      await tx.conversation.update({
        where: { id: body.conversationId },
        data: { lastMessageAt: now },
      });
    });

    const loopState: LoopState = {
      toolStepLimitReached: false,
      budgetLimitReached: false,
    };
    const priorToolSteps = 0;
    const stepBudget = createStepToolBudget(compactionThreshold);
    const tools = toolsEnabled
      ? buildToolSet({
          userId,
          compactionThreshold,
          stepBudget,
          scrapedCache: new Map<string, string>(),
        })
      : undefined;

    const result = streamText({
      model: resolved.model,
      instructions,
      messages,
      maxOutputTokens,
      abortSignal: controller.signal,
      ...(tools
        ? {
            tools,
            stopWhen: isStepCount(MAX_TOOL_STEPS - priorToolSteps + 1),
            prepareStep: async ({ stepNumber, messages: stepMessages }) => {
              const totalStepIndex = priorToolSteps + stepNumber;
              if (totalStepIndex >= MAX_TOOL_STEPS) {
                loopState.toolStepLimitReached = true;
                return {
                  toolChoice: "none" as const,
                  messages: [
                    ...stepMessages,
                    {
                      role: "user" as const,
                      content: `You have reached the tool step limit (${MAX_TOOL_STEPS} steps). Do not call any more tools. Summarize your progress and answer with the information gathered so far.`,
                    },
                  ],
                };
              }

              const estimatedStepTokens = estimateModelMessagesTokens(
                instructions,
                stepMessages
              );
              const remainingBudget =
                compactionThreshold - estimatedStepTokens - TOOL_SCHEMA_TOKENS;
              if (remainingBudget < MIN_READ_ARTICLE_TOKENS) {
                loopState.budgetLimitReached = true;
                return {
                  toolChoice: "none" as const,
                  messages: [
                    ...stepMessages,
                    {
                      role: "user" as const,
                      content:
                        "The conversation has reached its context budget limit. Do not call any more tools. Answer the user using the information gathered so far.",
                    },
                  ],
                };
              }

              stepBudget.reset(remainingBudget);
              return {};
            },
          }
        : {}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...(resolved.providerOptions ? { providerOptions: resolved.providerOptions as any } : {}),
    });

    // Server-side tee: runs independently of client connection so closing the
    // tab still finishes generation and persists parts + usage (D19).
    generationStarted = true;
    void consumeAndPersist({
      stream: result.stream,
      conversationId: body.conversationId,
      userId,
      assistantMessageId,
      userText: titleUserText,
      isFirstTurn,
      controller,
      loopState,
      priorToolSteps,
    }).catch((err) => {
      console.error("[Chat] Failed to persist assistant message:", err);
      unregisterActiveGeneration(body.conversationId, controller);
    });

    let lastStepInputTokens: number | null = null;
    const uiStream = toUIMessageStream({
      stream: result.stream,
      sendReasoning: true,
      generateMessageId: () => assistantMessageId,
      messageMetadata: ({ part }) => {
        if (part.type === "start") {
          return {
            modelId: resolved.record.id,
            modelLabel: resolved.label,
            effort: resolved.effort,
            omittedTurns,
            truncatedItemIds,
          };
        }
        if (part.type === "finish-step") {
          if (typeof part.usage?.inputTokens === "number") {
            lastStepInputTokens = part.usage.inputTokens;
          }
          return undefined;
        }
        if (part.type === "finish") {
          return {
            modelId: resolved.record.id,
            modelLabel: resolved.label,
            effort: resolved.effort,
            omittedTurns,
            truncatedItemIds,
            inputTokens: part.totalUsage?.inputTokens ?? null,
            lastStepInputTokens:
              lastStepInputTokens ?? part.totalUsage?.inputTokens ?? null,
            outputTokens: part.totalUsage?.outputTokens ?? null,
            reasoningTokens:
              part.totalUsage?.outputTokenDetails?.reasoningTokens ?? null,
            toolStepLimitReached: loopState.toolStepLimitReached,
            budgetLimitReached: loopState.budgetLimitReached,
          };
        }
        return undefined;
      },
    });

    return createUIMessageStreamResponse({ stream: uiStream });
  } catch (err) {
    if (err instanceof ConversationDeletedError) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    console.error("[Chat] Error starting generation:", err);
    const msg = err instanceof Error ? err.message : "Failed to start conversation";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    if (!generationStarted) {
      unregisterActiveGeneration(body.conversationId, controller);
    }
  }
}
