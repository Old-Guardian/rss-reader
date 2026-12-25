import { NextRequest, NextResponse } from "next/server";
import type { UIMessageChunk } from "ai";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import {
  AIModelNotFoundError,
  resolveChatModel,
  resolveChatModelWithPrecedence,
  type ResolvedTaskModel,
} from "@/lib/ai/registry";
import {
  loadAgentForUser,
  loadAllowedToolNamesForConversation,
  loadConversationAgent,
  type EffectiveAgent,
} from "@/lib/ai/agents";
import {
  beginActiveCompaction,
  finishActiveCompaction,
  registerActiveGeneration,
  unregisterActiveGeneration,
  type PendingChatRequest,
} from "@/lib/ai/conversation/active";
import {
  checkInstructionsFit,
  computeContextBudget,
  countToolSteps,
  estimateMessageTokens,
  estimateNextRequestTokens,
  estimateTokens,
  planCompactionRange,
  selectEffectiveCompaction,
  type BudgetMessage,
} from "@/lib/ai/conversation/budget";
import { runCompaction, type CompactionResult } from "@/lib/ai/conversation/compaction";
import { prepareArticleSnapshots } from "@/lib/ai/conversation/snapshot";
import {
  buildContinuationAssistantMessages,
  buildConversationInstructions,
  buildConversationMessages,
  extractTextFromParts,
  type ContextItemInput,
  type HistoryMessageInput,
} from "@/lib/ai/conversation/prompt";
import type { EffortLevel } from "@/lib/ai/effort";
import { startAssistantReply } from "@/lib/ai/conversation/stream-reply";
import {
  APPROVAL_ERROR_MESSAGES,
  buildRejectionResultPart,
  findToolCallStepIndex,
  recoverConversation,
} from "@/lib/ai/conversation/recovery";
import {
  ALLOWABLE_CONVERSATION_TOOLS,
  executeApprovedToolCall,
} from "@/lib/ai/tools/approvals";
import {
  generateConversationTitle,
} from "@/lib/ai/conversation/title";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";

const MAX_USER_CHARS = 20_000;
const MAX_ARTICLES_PER_MESSAGE = 10;

class ConversationDeletedError extends Error {
  constructor() {
    super("Conversation deleted");
    this.name = "ConversationDeletedError";
  }
}

class AnswerConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnswerConflictError";
  }
}

class AgentNotFoundError extends Error {
  constructor() {
    super("Agent not found. It may have been deleted.");
    this.name = "AgentNotFoundError";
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
  agentId: z.string().trim().min(1).max(128).nullable().optional(),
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

const answerRequestSchema = z.object({
  conversationId: z.string().trim().min(1).max(128),
  action: z.literal("answer"),
  messageId: z.string().trim().min(1).max(128),
  approvalId: z.string().trim().min(1).max(128),
  decision: z.enum(["approve", "reject", "allow"]),
}).strict();

const parsedChatRequestSchema = z.discriminatedUnion("action", [
  sendRequestSchema,
  editRequestSchema,
  regenerateRequestSchema,
  answerRequestSchema,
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

type ParsedChatRequest = z.infer<typeof parsedChatRequestSchema>;

function sanitizeJsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function hasToolResultPart(parts: unknown[], toolCallId: string): boolean {
  return parts.some(
    (p) =>
      p &&
      typeof p === "object" &&
      (p as { type?: unknown }).type === "tool-result" &&
      (p as { toolCallId?: unknown }).toolCallId === toolCallId
  );
}

export async function POST(req: NextRequest): Promise<Response> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const rawAction =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).action
      : undefined;

  // Send/edit/regenerate always count against the chat rate limit. Answers
  // only count when they will resume generation (checked inside handleAnswer).
  if (rawAction !== "answer") {
    const rl = await checkRateLimit(`ai:chat:${userId}`, 30, 60);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Rate limit exceeded. Try again later." },
        { status: 429, headers: rateLimitHeaders(rl, 30) }
      );
    }
  }

  let body: ParsedChatRequest;
  try {
    body = chatRequestSchema.parse(raw) as ParsedChatRequest;
  } catch (err) {
    const message =
      err instanceof z.ZodError ? err.issues[0].message : "Invalid request body";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  if (body.action === "answer") {
    return handleAnswer(body, userId);
  }
  return handleChatRequest(body, userId);
}

type ConversationAgentRow = {
  id: string;
  userId: string;
  title: string | null;
  agentId: string | null;
  agentName: string | null;
};

async function resolveRequestAgent(opts: {
  userId: string;
  existingConv: ConversationAgentRow | null;
  requestedAgentId: string | null | undefined;
  action: "send" | "edit" | "regenerate";
}): Promise<EffectiveAgent> {
  if (opts.existingConv) {
    return loadConversationAgent({
      userId: opts.userId,
      agentId: opts.existingConv.agentId,
      agentName: opts.existingConv.agentName,
    });
  }
  if (opts.action === "send" && opts.requestedAgentId) {
    const loaded = await loadAgentForUser(opts.requestedAgentId, opts.userId);
    if (!loaded) throw new AgentNotFoundError();
    return loaded;
  }
  return loadConversationAgent({
    userId: opts.userId,
    agentId: null,
    agentName: null,
  });
}

function instructionsTooLongResponse(): NextResponse {
  return NextResponse.json(
    {
      error:
        "The instructions are too long for the selected model's context. Shorten the custom instructions or agent instructions, or choose a model with a larger context.",
      code: "instructions_too_long",
    },
    { status: 400 }
  );
}

async function handleChatRequest(
  body: Exclude<ParsedChatRequest, { action: "answer" }>,
  userId: string
): Promise<Response> {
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
  let existingConv = await prisma.conversation.findUnique({
    where: { id: body.conversationId },
    select: {
      id: true,
      userId: true,
      title: true,
      agentId: true,
      agentName: true,
    },
  });
  if (existingConv && existingConv.userId !== userId) {
    return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  }
  if (body.action !== "send" && !existingConv) {
    return NextResponse.json({ error: "Message not found" }, { status: 404 });
  }
  if (
    existingConv &&
    body.action === "send" &&
    body.agentId &&
    existingConv.agentId !== body.agentId
  ) {
    return NextResponse.json(
      {
        error:
          "This conversation's agent is fixed once it starts and cannot be changed.",
      },
      { status: 409 }
    );
  }

  // Recover interrupted uploads/approvals before registering this request.
  if (existingConv) {
    await recoverConversation(existingConv.id);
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
    // Re-read after taking the per-conversation lock so two concurrent first
    // sends cannot both create the conversation or choose different agents.
    const freshConv = await prisma.conversation.findUnique({
      where: { id: body.conversationId },
      select: {
        id: true,
        userId: true,
        title: true,
        agentId: true,
        agentName: true,
      },
    });
    if (freshConv && freshConv.userId !== userId) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    if (!existingConv && freshConv) {
      existingConv = freshConv;
      if (body.action !== "send") {
        return NextResponse.json({ error: "Message not found" }, { status: 404 });
      }
    } else if (existingConv && freshConv) {
      existingConv = freshConv;
    } else if (existingConv && !freshConv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    if (
      existingConv &&
      body.action === "send" &&
      body.agentId &&
      existingConv.agentId !== body.agentId
    ) {
      return NextResponse.json(
        {
          error:
            "This conversation's agent is fixed once it starts and cannot be changed.",
        },
        { status: 409 }
      );
    }

    const requestedNewAgentId =
      !existingConv && body.action === "send" ? body.agentId ?? null : null;
    let effectiveAgent: EffectiveAgent;
    try {
      effectiveAgent = await resolveRequestAgent({
        userId,
        existingConv,
        requestedAgentId: requestedNewAgentId,
        action: body.action,
      });
    } catch (err) {
      if (err instanceof AgentNotFoundError) {
        return NextResponse.json({ error: err.message }, { status: 404 });
      }
      throw err;
    }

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
            effort: true,
            inputTokens: true,
            lastStepInputTokens: true,
            omittedTurns: true,
            truncatedItemIds: true,
            createdAt: true,
            toolApprovals: {
              where: { status: "pending" },
              orderBy: { order: "asc" },
              select: { id: true, toolCallId: true, toolName: true },
            },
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

    // Sending a new message rejects all pending approval requests in the same
    // transaction that saves the message. Build the prompt from the patched
    // history so the model already sees the rejections.
    const pendingRowsToReject =
      body.action === "send"
        ? existingMessages.flatMap((m) =>
            m.toolApprovals.map((a) => ({
              ...a,
              messageId: m.id,
              messageStatus: m.status,
            }))
          )
        : [];

    const patchedMessages: LoadedMessage[] = existingMessages.map((m) => {
      if (body.action !== "send" || m.toolApprovals.length === 0) return m;
      const parts: unknown[] = Array.isArray(m.parts) ? [...m.parts] : [];
      for (const approval of m.toolApprovals) {
        if (hasToolResultPart(parts, approval.toolCallId)) continue;
        parts.push(
          buildRejectionResultPart(
            parts,
            approval.toolCallId,
            approval.toolName,
            APPROVAL_ERROR_MESSAGES.rejectedByNewMessage
          )
        );
      }
      return {
        ...m,
        parts: parts as unknown as LoadedMessage["parts"],
        status: m.status === "awaiting_approval" ? "complete" : m.status,
      };
    });

    const patchedRejectedAwaitingFirst =
      body.action === "send"
        ? patchedMessages.find(
            (m) =>
              m.role === "assistant" &&
              m.status === "complete" &&
              existingMessages.find((e) => e.id === m.id)?.status ===
                "awaiting_approval"
          ) ?? null
        : null;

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

    const lastReplyMessage = (() => {
      if (existingMessages.length === 0) return null;
      if (body.action === "edit" && targetMessage) {
        return (
          [...existingMessages]
            .reverse()
            .find((m) => m.role === "assistant" && m.seq < targetMessage!.seq) ??
          null
        );
      }
      if (body.action === "regenerate" && targetMessage) {
        return (
          [...existingMessages]
            .reverse()
            .find(
              (m) => m.role === "assistant" && m.seq <= targetMessage!.seq
            ) ?? null
        );
      }
      return [...existingMessages].reverse().find((m) => m.role === "assistant") ?? null;
    })();

    // Resolve the selected model before writes: manual > last reply > agent
    // default > chat default (deleted/unusable fallback candidates skip ahead).
    let resolved: ResolvedTaskModel | null;
    try {
      resolved = await resolveChatModelWithPrecedence(userId, {
        conversationId: body.conversationId,
        manualModelId: body.modelId,
        manualEffort: body.effort,
        lastReply: lastReplyMessage
          ? {
              modelId: lastReplyMessage.modelId,
              effort: lastReplyMessage.effort,
            }
          : undefined,
        agentDefault: {
          modelId: effectiveAgent.defaultModelId,
          effort: effectiveAgent.defaultEffort,
        },
      });
    } catch (err) {
      if (err instanceof AIModelNotFoundError) {
        return NextResponse.json({ error: "Model not found" }, { status: 404 });
      }
      const planResponse = planErrorResponse(err);
      if (planResponse) return planResponse;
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
        select: { language: true, customInstructions: true },
      }),
    ]);

    const ownerIdOf = (item: LoadedContextItem): string | null =>
      item.messageId ?? firstExistingUserId;

    const historyMessages =
      body.action === "send" ? patchedMessages : existingMessages;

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
      baseHistoryMessages = historyMessages;
      compactableSourceMessages = historyMessages;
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
      .map((s) => ({ id: crypto.randomUUID(), ...s }));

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
    const modelSupportsTools = Boolean(resolved.record.supportsTools);
    const allowedToolNames = effectiveAgent.allowedToolNames;
    const toolsEnabled = modelSupportsTools && allowedToolNames.length > 0;
    const instructions = buildConversationInstructions(language, new Date(), {
      toolsEnabled: modelSupportsTools,
      allowedToolNames,
      customInstructions: aiSettings?.customInstructions ?? "",
      agentPrompt: effectiveAgent.prompt,
    });
    const instructionsFit = checkInstructionsFit({
      instructions,
      contextLength: resolved.record.contextLength,
      maxOutput: resolved.record.maxOutput,
      providerKind: resolved.effectiveKind,
      effort: resolved.effort,
    });
    if (!instructionsFit.ok) {
      return instructionsTooLongResponse();
    }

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

    const budgetMessages: BudgetMessage[] = historyMessages.map((m) => ({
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
          conversationId: body.conversationId,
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
          const planResponse = planErrorResponse(err);
          if (planResponse) return planResponse;
          console.error(
            "[Chat] Automatic compaction failed, falling back to omitting older turns:",
            err
          );
        }
      }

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

    const assistantMessageId = crypto.randomUUID();
    const now = new Date();

    // All writes happen in one transaction after the model is resolved,
    // compaction finishes, and the prompt is built; any earlier failure leaves
    // existing history and pending approvals untouched.
    await prisma.$transaction(async (tx) => {
      if (!existingConv) {
        if (requestedNewAgentId) {
          const agentExists = await tx.agent.findFirst({
            where: { id: requestedNewAgentId, userId },
            select: { id: true },
          });
          if (!agentExists) throw new AgentNotFoundError();
        }
        await tx.conversation.create({
          data: {
            id: body.conversationId,
            userId,
            agentId: requestedNewAgentId,
            lastMessageAt: now,
          },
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

      if (body.action === "send") {
        if (pendingRowsToReject.length > 0) {
          const rejectIds = pendingRowsToReject.map((a) => a.id);
          const updated = await tx.conversationToolApproval.updateMany({
            where: { id: { in: rejectIds }, status: "pending" },
            data: {
              status: "rejected",
              error: APPROVAL_ERROR_MESSAGES.rejectedByNewMessage,
              answeredAt: now,
            },
          });
          if (updated.count !== rejectIds.length) {
            throw new AnswerConflictError(
              "A pending approval request changed while sending the message."
            );
          }
          for (const msg of patchedMessages) {
            if (msg.toolApprovals.length === 0) continue;
            await tx.conversationMessage.updateMany({
              where: {
                id: msg.id,
                status:
                  existingMessages.find((e) => e.id === msg.id)?.status ?? "",
              },
              data: {
                parts: msg.parts as Prisma.InputJsonValue,
                status: msg.status,
                error: null,
              },
            });
          }
        }
      }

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
          streamingStartedAt: now,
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

    if (
      body.action === "send" &&
      patchedRejectedAwaitingFirst &&
      existingConv &&
      !existingConv.title
    ) {
      const firstUserText =
        existingMessages.find((m) => m.role === "user")?.parts;
      const rejectedAssistantText = Array.isArray(patchedRejectedAwaitingFirst.parts)
        ? patchedRejectedAwaitingFirst.parts
            .filter(
              (p): p is { type: "text"; text: string } =>
                Boolean(
                  p &&
                    typeof p === "object" &&
                    (p as { type?: unknown }).type === "text" &&
                    typeof (p as { text?: unknown }).text === "string"
                )
            )
            .map((p) => p.text)
            .join("")
        : "";
      if (firstUserText) {
        const text = Array.isArray(firstUserText)
          ? firstUserText
              .filter(
                (p): p is { type: "text"; text: string } =>
                  Boolean(
                    p &&
                      typeof p === "object" &&
                      (p as { type?: unknown }).type === "text" &&
                      typeof (p as { text?: unknown }).text === "string"
                  )
              )
              .map((p) => p.text)
              .join("")
          : "";
        if (text.trim()) {
          void generateConversationTitle(
            userId,
            body.conversationId,
            text.trim(),
            rejectedAssistantText
          );
        }
      }
    }

    const response = startAssistantReply({
      userId,
      conversationId: body.conversationId,
      assistantMessageId,
      resolved,
      instructions,
      messages,
      maxOutputTokens,
      compactionThreshold,
      toolsEnabled,
      modelSupportsTools,
      allowedToolNames,
      controller,
      isFirstTurn,
      titleUserText,
      priorToolSteps: 0,
      seenToolCallIds: new Set<string>(),
      omittedTurns,
      truncatedItemIds,
    });
    generationStarted = true;
    return response;
  } catch (err) {
    if (err instanceof AgentNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof ConversationDeletedError) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    if (err instanceof AnswerConflictError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    const planResponse = planErrorResponse(err);
    if (planResponse) return planResponse;
    console.error("[Chat] Error starting generation:", err);
    const msg = err instanceof Error ? err.message : "Failed to start conversation";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    if (!generationStarted) {
      unregisterActiveGeneration(body.conversationId, controller);
    }
  }
}

type LoadedApprovalRow = {
  id: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  preview: unknown;
  order: number;
  status: string;
};

type AnsweredRowForUi = {
  toolCallId: string;
  toolName: string;
  status: "done" | "failed" | "rejected";
  output: unknown;
  errorText: string | null;
};

/** What a tool result may still use, as `prepareStep` works it out in the loop. */
async function answerToolBudget(
  message: { id: string; lastStepInputTokens: number | null },
  model: ResolvedTaskModel | null
): Promise<{ compactionThreshold: number; remainingTokens: number }> {
  const { compactionThreshold } = computeContextBudget({
    contextLength: model?.record.contextLength ?? null,
    maxOutput: model?.record.maxOutput ?? null,
    providerKind: model?.effectiveKind ?? "openai-compatible",
    effort: model?.effort ?? null,
  });
  // Read again each time: earlier answers of this step have added results.
  const fresh = await prisma.conversationMessage.findUnique({
    where: { id: message.id },
    select: { parts: true },
  });
  const parts = Array.isArray(fresh?.parts) ? fresh.parts : [];
  const lastStep = countToolSteps(parts) - 1;
  const sinceLastRequest =
    message.lastStepInputTokens === null
      ? parts
      : parts.filter(
          (p) => (p as { stepIndex?: unknown } | null)?.stepIndex === lastStep
        );
  const used =
    (message.lastStepInputTokens ?? 0) + estimateMessageTokens(sinceLastRequest);
  return { compactionThreshold, remainingTokens: compactionThreshold - used };
}

async function handleAnswer(
  body: z.infer<typeof answerRequestSchema>,
  userId: string
): Promise<Response> {
  const conv = await prisma.conversation.findUnique({
    where: { id: body.conversationId },
    select: { id: true, userId: true, title: true, agentId: true, agentName: true },
  });
  if (!conv || conv.userId !== userId) {
    return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  }

  await recoverConversation(conv.id);

  const controller = registerActiveGeneration(conv.id);
  if (!controller) {
    return NextResponse.json(
      { error: "A response is already being generated for this conversation" },
      { status: 409 }
    );
  }

  let streamStarted = false;

  try {
    // Load the conversation's agent fresh for this request (edits apply now).
    const effectiveAgent = await loadConversationAgent({
      userId,
      agentId: conv.agentId,
      agentName: conv.agentName,
    });

    const message = await prisma.conversationMessage.findFirst({
      where: { id: body.messageId, conversationId: conv.id },
      select: {
        id: true,
        seq: true,
        role: true,
        status: true,
        parts: true,
        modelId: true,
        modelLabel: true,
        effort: true,
        inputTokens: true,
        lastStepInputTokens: true,
        outputTokens: true,
        reasoningTokens: true,
        omittedTurns: true,
        truncatedItemIds: true,
        toolStepLimitReached: true,
        budgetLimitReached: true,
      },
    });
    if (!message) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 });
    }
    const lastMessage = await prisma.conversationMessage.findFirst({
      where: { conversationId: conv.id },
      orderBy: { seq: "desc" },
      select: { id: true },
    });
    if (
      message.role !== "assistant" ||
      message.status !== "awaiting_approval" ||
      lastMessage?.id !== message.id
    ) {
      return NextResponse.json(
        { error: "This reply is not waiting for approval" },
        { status: 409 }
      );
    }

    const row = await prisma.conversationToolApproval.findFirst({
      where: {
        id: body.approvalId,
        conversationId: conv.id,
        messageId: message.id,
      },
      select: {
        id: true,
        toolCallId: true,
        toolName: true,
        input: true,
        preview: true,
        order: true,
        status: true,
      },
    });
    if (!row) {
      return NextResponse.json(
        { error: "Approval request not found" },
        { status: 404 }
      );
    }
    if (row.status !== "pending") {
      return NextResponse.json(
        { error: "This approval request has already been answered" },
        { status: 409 }
      );
    }
    if (
      body.decision === "allow" &&
      !ALLOWABLE_CONVERSATION_TOOLS.has(row.toolName)
    ) {
      return NextResponse.json(
        { error: "This tool cannot be allowed for the conversation" },
        { status: 400 }
      );
    }

    const pendingRows = await prisma.conversationToolApproval.findMany({
      where: { messageId: message.id, status: "pending" },
      orderBy: { order: "asc" },
      select: {
        id: true,
        toolCallId: true,
        toolName: true,
        input: true,
        preview: true,
        order: true,
        status: true,
      },
    });

    const affectedIds =
      body.decision === "allow"
        ? pendingRows
            .filter((r) => r.toolName === row.toolName)
            .map((r) => r.id)
        : [row.id];
    const remainingPendingCount = pendingRows.filter(
      (r) => !affectedIds.includes(r.id)
    ).length;
    const willResume = remainingPendingCount === 0;

    // If this answer resumes generation, make the refusable checks before
    // writing anything. The row stays pending on any failure.
    let resolved: ResolvedTaskModel | null = null;
    let answerSetup: {
      instructions: string;
      modelSupportsTools: boolean;
      allowedToolNames: string[];
      toolsEnabled: boolean;
    } | null = null;
    if (willResume) {
      const rl = await checkRateLimit(`ai:chat:${userId}`, 30, 60);
      if (!rl.allowed) {
        return NextResponse.json(
          { error: "Rate limit exceeded. Try again later." },
          { status: 429, headers: rateLimitHeaders(rl, 30) }
        );
      }
      if (!message.modelId) {
        return NextResponse.json(
          {
            error:
              "The original model for this reply is no longer available. Regenerate this reply or send a new message.",
            code: "model_unavailable",
          },
          { status: 409 }
        );
      }
      try {
        resolved = await resolveChatModel(userId, {
          conversationId: conv.id,
          modelId: message.modelId,
          effort: (message.effort as "off" | "low" | "medium" | "high" | null) ?? undefined,
        });
      } catch (err) {
        if (err instanceof AIModelNotFoundError) {
          return NextResponse.json(
            {
              error:
                "The original model for this reply was deleted. Regenerate this reply or send a new message.",
              code: "model_unavailable",
            },
            { status: 409 }
          );
        }
        const planResponse = planErrorResponse(err);
        if (planResponse) return planResponse;
        const msg =
          err instanceof Error ? err.message : "Failed to load the original model";
        return NextResponse.json({ error: msg }, { status: 503 });
      }
      if (!resolved) {
        return NextResponse.json(
          {
            error:
              "The original model for this reply is not configured. Regenerate this reply or send a new message.",
            code: "model_unavailable",
          },
          { status: 409 }
        );
      }

      const answerSettings = await prisma.aISettings.findUnique({
        where: { userId },
        select: { language: true, customInstructions: true },
      });
      const language = answerSettings?.language || "en";
      const modelSupportsTools = Boolean(resolved.record.supportsTools);
      const allowedToolNames = effectiveAgent.allowedToolNames;
      const toolsEnabled = modelSupportsTools && allowedToolNames.length > 0;
      const instructions = buildConversationInstructions(language, new Date(), {
        toolsEnabled: modelSupportsTools,
        allowedToolNames,
        customInstructions: answerSettings?.customInstructions ?? "",
        agentPrompt: effectiveAgent.prompt,
      });
      const fit = checkInstructionsFit({
        instructions,
        contextLength: resolved.record.contextLength,
        maxOutput: resolved.record.maxOutput,
        providerKind: resolved.effectiveKind,
        effort: resolved.effort,
      });
      if (!fit.ok) {
        return instructionsTooLongResponse();
      }
      answerSetup = {
        instructions,
        modelSupportsTools,
        allowedToolNames,
        toolsEnabled,
      };
    }

    if (controller.signal.aborted) {
      return NextResponse.json({
        data: { stopped: true, pending: remainingPendingCount },
      });
    }

    const now = new Date();
    const answeredForUi: AnsweredRowForUi[] = [];

    if (body.decision === "reject") {
      try {
        await prisma.$transaction(async (tx) => {
          const updated = await tx.conversationToolApproval.updateMany({
            where: { id: row.id, messageId: message.id, status: "pending" },
            data: {
              status: "rejected",
              error: APPROVAL_ERROR_MESSAGES.rejected,
              answeredAt: now,
            },
          });
          if (updated.count !== 1) {
            throw new AnswerConflictError(
              "This approval request has already been answered"
            );
          }
          const fresh = await tx.conversationMessage.findUnique({
            where: { id: message.id },
            select: { parts: true },
          });
          if (!fresh) throw new AnswerConflictError("Message not found");
          const parts: unknown[] = Array.isArray(fresh.parts) ? [...fresh.parts] : [];
          if (!hasToolResultPart(parts, row.toolCallId)) {
            parts.push(
              buildRejectionResultPart(parts, row.toolCallId, row.toolName)
            );
          }
          await tx.conversationMessage.update({
            where: { id: message.id },
            data: { parts: parts as Prisma.InputJsonValue },
          });
        });
      } catch (err) {
        if (err instanceof AnswerConflictError) {
          return NextResponse.json({ error: err.message }, { status: 409 });
        }
        throw err;
      }
      answeredForUi.push({
        toolCallId: row.toolCallId,
        toolName: row.toolName,
        status: "rejected",
        output: null,
        errorText: APPROVAL_ERROR_MESSAGES.rejected,
      });

      if (remainingPendingCount > 0) {
        return NextResponse.json({ data: { pending: remainingPendingCount } });
      }
      if (controller.signal.aborted) {
        await prisma.conversationMessage.updateMany({
          where: { id: message.id, status: "awaiting_approval" },
          data: { status: "stopped", error: null },
        });
        return NextResponse.json({ data: { stopped: true, pending: 0 } });
      }
    } else {
      // approve / allow: claim atomically before executing anything.
      try {
        await prisma.$transaction(async (tx) => {
          if (body.decision === "allow") {
            const freshConv = await tx.conversation.findUnique({
              where: { id: conv.id },
              select: { allowedTools: true },
            });
            if (!freshConv) throw new AnswerConflictError("Conversation not found");
            const allowedNow = await loadAllowedToolNamesForConversation(
              tx,
              userId,
              conv.id
            );
            if (
              allowedNow?.includes(row.toolName) &&
              !freshConv.allowedTools.includes(row.toolName)
            ) {
              await tx.conversation.update({
                where: { id: conv.id },
                data: { allowedTools: { push: row.toolName } },
              });
            }
            const updated = await tx.conversationToolApproval.updateMany({
              where: {
                id: { in: affectedIds },
                messageId: message.id,
                status: "pending",
              },
              data: { status: "executing", answeredAt: now },
            });
            if (updated.count !== affectedIds.length) {
              throw new AnswerConflictError(
                "One or more approval requests were already answered"
              );
            }
          } else {
            const updated = await tx.conversationToolApproval.updateMany({
              where: { id: row.id, messageId: message.id, status: "pending" },
              data: { status: "executing", answeredAt: now },
            });
            if (updated.count !== 1) {
              throw new AnswerConflictError(
                "This approval request has already been answered"
              );
            }
          }
        });
      } catch (err) {
        if (err instanceof AnswerConflictError) {
          return NextResponse.json({ error: err.message }, { status: 409 });
        }
        throw err;
      }

      // Fetched text must fit the reply's own model. Resolving can fail when the
      // reply does not resume yet; the default budget is then good enough.
      const answerModel =
        resolved ??
        (message.modelId
          ? await resolveChatModel(userId, {
              conversationId: conv.id,
              modelId: message.modelId,
              effort: (message.effort as EffortLevel | null) ?? undefined,
            }).catch(() => null)
          : null);

      const claimedRows: LoadedApprovalRow[] = await prisma.conversationToolApproval.findMany({
        where: { id: { in: affectedIds } },
        orderBy: { order: "asc" },
        select: {
          id: true,
          toolCallId: true,
          toolName: true,
          input: true,
          preview: true,
          order: true,
          status: true,
        },
      });

      const executionAllowedToolNames =
        (await loadAllowedToolNamesForConversation(
          prisma,
          userId,
          conv.id
        )) ?? effectiveAgent.allowedToolNames;

      let stoppedDuringExecution = false;
      let executionError: string | null = null;
      for (let i = 0; i < claimedRows.length; i++) {
        const claimed = claimedRows[i];
        if (controller.signal.aborted) {
          stoppedDuringExecution = true;
          const unstartedIds = claimedRows.slice(i).map((r) => r.id);
          if (unstartedIds.length > 0) {
            await prisma.conversationToolApproval
              .updateMany({
                where: { id: { in: unstartedIds }, status: "executing" },
                data: { status: "pending", answeredAt: null },
              })
              .catch(() => {});
          }
          break;
        }

        let outcome: { output: unknown; errorText: string | null };
        if (!executionAllowedToolNames.includes(claimed.toolName)) {
          const msg = `Tool "${claimed.toolName}" is not enabled for this conversation's agent anymore, so it was not executed.`;
          outcome = { output: { error: msg }, errorText: msg };
        } else {
          try {
            outcome = await executeApprovedToolCall({
              userId,
              conversationId: conv.id,
              messageId: message.id,
              toolName: claimed.toolName,
              input: claimed.input,
              ...(await answerToolBudget(message, answerModel)),
            });
          } catch (err) {
            const msg =
              err instanceof Error ? err.message : "Tool execution failed.";
            outcome = { output: { error: msg }, errorText: msg };
          }
        }
        const status = outcome.errorText ? "failed" : "done";
        const error = outcome.errorText;
        const resultJson = sanitizeJsonValue(outcome.output);

        try {
          await prisma.$transaction(async (tx) => {
            const updated = await tx.conversationToolApproval.updateMany({
              where: { id: claimed.id, status: "executing" },
              data: {
                status,
                error,
                result: resultJson as Prisma.InputJsonValue,
              },
            });
            if (updated.count !== 1) {
              throw new AnswerConflictError(
                "Approval state changed while executing"
              );
            }
            const fresh = await tx.conversationMessage.findUnique({
              where: { id: message.id },
              select: { parts: true },
            });
            if (!fresh) throw new AnswerConflictError("Message not found");
            const parts: unknown[] = Array.isArray(fresh.parts) ? [...fresh.parts] : [];
            if (!hasToolResultPart(parts, claimed.toolCallId)) {
              const stepIndex = findToolCallStepIndex(parts, claimed.toolCallId);
              parts.push({
                type: "tool-result",
                toolCallId: claimed.toolCallId,
                toolName: claimed.toolName,
                output: resultJson,
                ...(stepIndex !== undefined ? { stepIndex } : {}),
              });
            }
            await tx.conversationMessage.update({
              where: { id: message.id },
              data: { parts: parts as Prisma.InputJsonValue },
            });
          });
        } catch (err) {
          console.error("[Answer] Failed to save executed action:", err);
          executionError =
            "The action ran, but its result could not be saved. Check whether it took effect.";
          const unstartedIds = claimedRows.slice(i + 1).map((r) => r.id);
          if (unstartedIds.length > 0) {
            await prisma.conversationToolApproval
              .updateMany({
                where: { id: { in: unstartedIds }, status: "executing" },
                data: { status: "pending", answeredAt: null },
              })
              .catch(() => {});
          }
          break;
        }

        answeredForUi.push({
          toolCallId: claimed.toolCallId,
          toolName: claimed.toolName,
          status,
          output: resultJson,
          errorText: error,
        });
      }

      if (executionError) {
        try {
          await prisma.conversationMessage.updateMany({
            where: {
              id: message.id,
              status: { in: ["awaiting_approval", "streaming"] },
            },
            data: { status: "error", error: executionError, streamingStartedAt: null },
          });
        } catch {
          /* ignore */
        }
        return NextResponse.json({ error: executionError }, { status: 500 });
      }

      if (stoppedDuringExecution || controller.signal.aborted) {
        const pendingNow = await prisma.conversationToolApproval.count({
          where: { messageId: message.id, status: "pending" },
        });
        if (pendingNow === 0) {
          await prisma.conversationMessage.updateMany({
            where: { id: message.id, status: "awaiting_approval" },
            data: { status: "stopped", error: null, streamingStartedAt: null },
          });
        }
        return NextResponse.json({
          data: { stopped: true, pending: pendingNow },
        });
      }

      const pendingNow = await prisma.conversationToolApproval.count({
        where: { messageId: message.id, status: "pending" },
      });
      if (pendingNow > 0) {
        return NextResponse.json({ data: { pending: pendingNow } });
      }
    }

    // No pending requests remain: set the same assistant message back to
    // streaming and continue the reply with its original model/effort.
    if (!resolved) {
      await prisma.conversationMessage
        .updateMany({
          where: { id: message.id, status: "awaiting_approval" },
          data: {
            status: "error",
            error:
              "The original model for this reply is no longer available. Regenerate this reply or send a new message.",
          },
        })
        .catch(() => {});
      return NextResponse.json(
        {
          error:
            "The original model for this reply is no longer available. Regenerate this reply or send a new message.",
          code: "model_unavailable",
        },
        { status: 409 }
      );
    }

    try {
      await prisma.conversationMessage.updateMany({
        where: { id: message.id, status: "awaiting_approval" },
        data: {
          status: "streaming",
          streamingStartedAt: new Date(),
          error: null,
        },
      });

      const [
        freshMessage,
        freshMessages,
        freshContextItems,
        freshCompactions,
        freshConv,
      ] = await Promise.all([
        prisma.conversationMessage.findUnique({
          where: { id: message.id },
          select: {
            id: true,
            seq: true,
            status: true,
            parts: true,
            modelId: true,
            effort: true,
            inputTokens: true,
            lastStepInputTokens: true,
            outputTokens: true,
            reasoningTokens: true,
            omittedTurns: true,
            truncatedItemIds: true,
            toolStepLimitReached: true,
            budgetLimitReached: true,
          },
        }),
        prisma.conversationMessage.findMany({
          where: { conversationId: conv.id },
          orderBy: { seq: "asc" },
          select: {
            id: true,
            seq: true,
            role: true,
            parts: true,
            modelId: true,
          },
        }),
        prisma.conversationContextItem.findMany({
          where: { conversationId: conv.id },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            title: true,
            url: true,
            sourceName: true,
            content: true,
          },
        }),
        prisma.conversationCompaction.findMany({
          where: { conversationId: conv.id },
          select: {
            id: true,
            throughMessageId: true,
            summary: true,
            createdAt: true,
            throughMessage: { select: { seq: true } },
          },
        }),
        prisma.conversation.findUnique({
          where: { id: conv.id },
          select: { title: true },
        }),
      ]);

      if (!freshMessage) {
        throw new Error("Message not found");
      }
      if (!answerSetup) {
        throw new Error("The reply setup was lost before continuing.");
      }
      const { instructions, modelSupportsTools, allowedToolNames, toolsEnabled } =
        answerSetup;

      const earlierMessages = freshMessages.filter(
        (m) => m.seq < freshMessage.seq
      );

      const effectiveCompaction = selectEffectiveCompaction(
        freshCompactions.map((c) => ({
          id: c.id,
          throughMessageId: c.throughMessageId,
          throughSeq: c.throughMessage.seq,
          summary: c.summary,
          createdAt: c.createdAt,
        })),
        freshMessage.seq
      );

      const historyForPrompt: HistoryMessageInput[] = earlierMessages
        .filter(
          (m) => m.seq > (effectiveCompaction?.throughSeq ?? -Infinity)
        )
        .map((m) => ({
          role: m.role as "user" | "assistant",
          parts: m.parts,
          modelId: m.modelId,
        }));

      const contextItemsForPrompt: ContextItemInput[] = freshContextItems.map(
        (i) => ({
          id: i.id,
          title: i.title,
          url: i.url,
          sourceName: i.sourceName,
          content: i.content,
        })
      );

      const {
        messages: baseMessages,
        maxOutputTokens,
        compactionThreshold,
      } = buildConversationMessages({
        contextItems: contextItemsForPrompt,
        summary: effectiveCompaction?.summary ?? null,
        history: historyForPrompt,
        contextLength: resolved.record.contextLength,
        maxOutput: resolved.record.maxOutput,
        providerKind: resolved.effectiveKind,
        effort: resolved.effort,
        instructions,
        supportsTools: toolsEnabled,
        // Turns were left out when this reply started: they still do not fit.
        fits: freshMessage.omittedTurns === 0,
      });

      const currentAssistantMessages = buildContinuationAssistantMessages(
        freshMessage.parts
      );
      const messages = [...baseMessages, ...currentAssistantMessages];

      const seenToolCallIds = new Set<string>();
      if (Array.isArray(freshMessage.parts)) {
        for (const part of freshMessage.parts) {
          if (
            part &&
            typeof part === "object" &&
            (part as { type?: unknown }).type === "tool-call" &&
            typeof (part as { toolCallId?: unknown }).toolCallId === "string"
          ) {
            seenToolCallIds.add((part as { toolCallId: string }).toolCallId);
          }
        }
      }

      const lastUser = [...earlierMessages]
        .reverse()
        .find((m) => m.role === "user");
      const titleUserText = lastUser
        ? extractTextFromParts(lastUser.parts).trim()
        : "";
      const isFirstTurn =
        !earlierMessages.some((m) => m.role === "assistant") &&
        !freshConv?.title;

      const initialUiChunks: UIMessageChunk[] = [];
      for (const answered of answeredForUi) {
        if (answered.status === "rejected") {
          initialUiChunks.push({
            type: "tool-output-error",
            toolCallId: answered.toolCallId,
            errorText: answered.errorText || APPROVAL_ERROR_MESSAGES.rejected,
          });
        } else if (answered.status === "failed") {
          initialUiChunks.push({
            type: "tool-output-available",
            toolCallId: answered.toolCallId,
            output: answered.output ?? { error: answered.errorText },
          });
        } else {
          initialUiChunks.push({
            type: "tool-output-available",
            toolCallId: answered.toolCallId,
            output: answered.output ?? null,
          });
        }
      }

      if (controller.signal.aborted) {
        await prisma.conversationMessage
          .updateMany({
            where: { id: message.id, status: "streaming" },
            data: { status: "stopped", error: null, streamingStartedAt: null },
          })
          .catch(() => {});
        return NextResponse.json({
          data: { stopped: true, pending: 0 },
        });
      }

      const response = startAssistantReply({
        userId,
        conversationId: conv.id,
        assistantMessageId: message.id,
        resolved,
        instructions,
        messages,
        maxOutputTokens,
        compactionThreshold,
        toolsEnabled,
        modelSupportsTools,
        allowedToolNames,
        controller,
        isFirstTurn,
        titleUserText,
        priorToolSteps: countToolSteps(freshMessage.parts),
        seenToolCallIds,
        existing: {
          parts: Array.isArray(freshMessage.parts) ? freshMessage.parts : [],
          inputTokens: freshMessage.inputTokens,
          lastStepInputTokens: freshMessage.lastStepInputTokens,
          outputTokens: freshMessage.outputTokens,
          reasoningTokens: freshMessage.reasoningTokens,
          toolStepLimitReached: freshMessage.toolStepLimitReached,
          budgetLimitReached: freshMessage.budgetLimitReached,
          omittedTurns: freshMessage.omittedTurns,
          truncatedItemIds: freshMessage.truncatedItemIds ?? [],
        },
        initialUiChunks,
      });
      streamStarted = true;
      return response;
    } catch (err) {
      const planResponse = planErrorResponse(err);
      if (planResponse) return planResponse;
      console.error("[Answer] Failed to continue after approval:", err);
      const msg =
        err instanceof Error
          ? err.message
          : "Failed to continue the reply after approval.";
      try {
        await prisma.conversationMessage.updateMany({
          where: {
            id: message.id,
            status: { in: ["awaiting_approval", "streaming"] },
          },
          data: { status: "error", error: msg, streamingStartedAt: null },
        });
      } catch {
        /* ignore */
      }
      return NextResponse.json({ error: msg }, { status: 500 });
    }
  } catch (err) {
    if (err instanceof ConversationDeletedError) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    if (err instanceof AnswerConflictError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    const planResponse = planErrorResponse(err);
    if (planResponse) return planResponse;
    console.error("[Answer] Error handling approval:", err);
    const msg =
      err instanceof Error ? err.message : "Failed to handle approval";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    if (!streamStarted) {
      unregisterActiveGeneration(conv.id, controller);
    }
  }
}
