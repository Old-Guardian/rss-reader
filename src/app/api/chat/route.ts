import { NextRequest, NextResponse } from "next/server";
import {
  createUIMessageStreamResponse,
  generateId,
  streamText,
  toUIMessageStream,
  type TextStreamPart,
  type ToolSet,
} from "ai";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { AIModelNotFoundError, resolveChatModel } from "@/lib/ai/registry";
import { outputTokenLimit } from "@/lib/ai/effort";
import {
  registerActiveGeneration,
  unregisterActiveGeneration,
} from "@/lib/ai/conversation/active";
import { snapshotArticlesForConversation } from "@/lib/ai/conversation/snapshot";
import {
  buildConversationInstructions,
  buildConversationMessages,
  reserveOutputTokens,
} from "@/lib/ai/conversation/prompt";
import {
  generateConversationTitle,
  setFallbackConversationTitle,
} from "@/lib/ai/conversation/title";

const MAX_USER_CHARS = 20_000;
const STALE_STREAMING_MS = 10 * 60 * 1000;

const chatRequestSchema = z.object({
  conversationId: z.string().trim().min(1).max(128),
  message: z.object({
    id: z.string().trim().min(1).max(128),
    role: z.literal("user"),
    parts: z
      .array(
        z.object({
          type: z.literal("text"),
          text: z.string(),
        })
      )
      .min(1),
  }),
  attachArticleIds: z.array(z.string().trim().min(1)).max(5).optional(),
  modelId: z.string().trim().min(1).max(128).optional(),
  effort: z.enum(["off", "low", "medium", "high"]).optional(),
});

type StoredPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string };

interface PersistedAccumulator {
  parts: StoredPart[];
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  sawAbort: boolean;
  errorMessage: string | null;
}

async function consumeAndPersist(opts: {
  stream: ReadableStream<TextStreamPart<ToolSet>>;
  conversationId: string;
  userId: string;
  assistantMessageId: string;
  userText: string;
  isFirstTurn: boolean;
  controller: AbortController;
}): Promise<void> {
  const acc: PersistedAccumulator = {
    parts: [],
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    sawAbort: false,
    errorMessage: null,
  };

  let activeReasoningIndex = -1;
  let activeTextIndex = -1;

  const reader = opts.stream.getReader();
  try {
    while (true) {
      const { done, value: part } = await reader.read();
      if (done) break;

      if (part.type === "reasoning-start") {
        activeReasoningIndex = acc.parts.push({ type: "reasoning", text: "" }) - 1;
      } else if (part.type === "reasoning-delta") {
        if (activeReasoningIndex < 0) {
          activeReasoningIndex = acc.parts.push({ type: "reasoning", text: "" }) - 1;
        }
        acc.parts[activeReasoningIndex].text += part.text;
      } else if (part.type === "reasoning-end") {
        activeReasoningIndex = -1;
      } else if (part.type === "text-start") {
        activeTextIndex = acc.parts.push({ type: "text", text: "" }) - 1;
      } else if (part.type === "text-delta") {
        if (activeTextIndex < 0) {
          activeTextIndex = acc.parts.push({ type: "text", text: "" }) - 1;
        }
        acc.parts[activeTextIndex].text += part.text;
      } else if (part.type === "text-end") {
        activeTextIndex = -1;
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

  const nonEmptyParts = acc.parts.filter((p) => p.text.length > 0);
  const assistantText = nonEmptyParts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("");

  try {
    await prisma.$transaction([
      prisma.conversationMessage.update({
        where: { id: opts.assistantMessageId },
        data: {
          parts: nonEmptyParts,
          status: finalStatus,
          error: finalStatus === "error" ? acc.errorMessage : null,
          inputTokens: acc.inputTokens,
          outputTokens: acc.outputTokens,
          reasoningTokens: acc.reasoningTokens,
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

  let body: z.infer<typeof chatRequestSchema>;
  try {
    const raw = await req.json();
    body = chatRequestSchema.parse(raw);
  } catch (err) {
    const message =
      err instanceof z.ZodError ? err.issues[0].message : "Invalid request body";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const userText = body.message.parts.map((p) => p.text).join("").trim();
  if (!userText) {
    return NextResponse.json({ error: "Message cannot be empty" }, { status: 400 });
  }
  if (userText.length > MAX_USER_CHARS) {
    return NextResponse.json(
      { error: `Message exceeds ${MAX_USER_CHARS} character limit` },
      { status: 400 }
    );
  }

  // Verify ownership (do not create yet; resolve the model before any writes)
  const existingConv = await prisma.conversation.findUnique({
    where: { id: body.conversationId },
    select: { id: true, userId: true },
  });
  if (existingConv && existingConv.userId !== userId) {
    return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  }

  // Enforce one active generation per conversation (I5)
  const controller = registerActiveGeneration(body.conversationId);
  if (!controller) {
    return NextResponse.json(
      { error: "A response is already being generated for this conversation" },
      { status: 409 }
    );
  }

  let generationStarted = false;

  try {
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

    if (!existingConv) {
      await prisma.conversation.create({
        data: { id: body.conversationId, userId },
      });
    }

    // Snapshot any requested articles (scoped to userId, duplicates skipped)
    if (body.attachArticleIds && body.attachArticleIds.length > 0) {
      await snapshotArticlesForConversation(
        body.conversationId,
        userId,
        body.attachArticleIds
      );
    }

    const assistantMessageId = generateId();

    // Expire any stale "streaming" placeholders older than 10 minutes (I6)
    await prisma.conversationMessage.updateMany({
      where: {
        conversationId: body.conversationId,
        status: "streaming",
        createdAt: { lt: new Date(Date.now() - STALE_STREAMING_MS) },
      },
      data: { status: "error", error: "Generation timed out" },
    });

    const [aiSettings, contextItems, existingMessages] = await Promise.all([
      prisma.aISettings.findUnique({
        where: { userId },
        select: { language: true },
      }),
      prisma.conversationContextItem.findMany({
        where: { conversationId: body.conversationId },
        orderBy: { createdAt: "asc" },
        select: { id: true, title: true, url: true, sourceName: true, content: true },
      }),
      prisma.conversationMessage.findMany({
        where: { conversationId: body.conversationId },
        orderBy: { seq: "asc" },
        select: { seq: true, role: true, parts: true },
      }),
    ]);

    const language = aiSettings?.language || "en";
    const instructions = buildConversationInstructions(language);
    const isFirstTurn = existingMessages.length === 0;

    const historyForPrompt = [
      ...existingMessages.map((m) => ({
        role: m.role as "user" | "assistant",
        parts: m.parts,
      })),
      { role: "user" as const, parts: body.message.parts },
    ];

    const { messages, omittedTurns } = buildConversationMessages({
      contextItems,
      history: historyForPrompt,
      contextLength: resolved.record.contextLength,
      maxOutput: resolved.record.maxOutput,
      instructions,
    });

    const lastSeq = existingMessages.at(-1)?.seq ?? 0;

    // Insert user message and assistant streaming placeholder atomically
    await prisma.$transaction([
      prisma.conversationMessage.create({
        data: {
          id: body.message.id,
          conversationId: body.conversationId,
          seq: lastSeq + 1,
          role: "user",
          parts: body.message.parts,
          status: "complete",
        },
      }),
      prisma.conversationMessage.create({
        data: {
          id: assistantMessageId,
          conversationId: body.conversationId,
          seq: lastSeq + 2,
          role: "assistant",
          parts: [],
          status: "streaming",
          modelId: resolved.record.id,
          modelLabel: resolved.label,
          effort: resolved.effort,
          omittedTurns,
        },
      }),
      prisma.conversation.update({
        where: { id: body.conversationId },
        data: { lastMessageAt: new Date() },
      }),
    ]);

    const maxOutputTokens = outputTokenLimit(
      resolved.effectiveKind,
      Math.min(reserveOutputTokens(resolved.record.maxOutput), 8192),
      resolved.effort,
      resolved.record.maxOutput
    );

    const result = streamText({
      model: resolved.model,
      instructions,
      messages,
      maxOutputTokens,
      abortSignal: controller.signal,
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
      userText,
      isFirstTurn,
      controller,
    }).catch((err) => {
      console.error("[Chat] Failed to persist assistant message:", err);
      unregisterActiveGeneration(body.conversationId, controller);
    });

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
          };
        }
        if (part.type === "finish") {
          return {
            modelId: resolved.record.id,
            modelLabel: resolved.label,
            effort: resolved.effort,
            omittedTurns,
            inputTokens: part.totalUsage?.inputTokens ?? null,
            outputTokens: part.totalUsage?.outputTokens ?? null,
            reasoningTokens:
              part.totalUsage?.outputTokenDetails?.reasoningTokens ?? null,
          };
        }
        return undefined;
      },
    });

    return createUIMessageStreamResponse({ stream: uiStream });
  } catch (err) {
    console.error("[Chat] Error starting generation:", err);
    const msg = err instanceof Error ? err.message : "Failed to start conversation";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    if (!generationStarted) {
      unregisterActiveGeneration(body.conversationId, controller);
    }
  }
}
