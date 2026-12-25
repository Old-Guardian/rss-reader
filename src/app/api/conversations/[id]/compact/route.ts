import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import {
  AIModelNotFoundError,
  resolveChatModelWithPrecedence,
} from "@/lib/ai/registry";
import { loadConversationAgent } from "@/lib/ai/agents";
import {
  markActiveCompactionCancelled,
  registerActiveGeneration,
  unregisterActiveGeneration,
} from "@/lib/ai/conversation/active";
import {
  planCompactionRange,
  selectEffectiveCompaction,
} from "@/lib/ai/conversation/budget";
import { runCompaction } from "@/lib/ai/conversation/compaction";
import { recoverConversation } from "@/lib/ai/conversation/recovery";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";

const compactRequestSchema = z.object({
  modelId: z.string().trim().min(1).max(128).optional(),
  effort: z.enum(["off", "low", "medium", "high"]).optional(),
});

class ConversationDeletedError extends Error {
  constructor() {
    super("Conversation deleted");
    this.name = "ConversationDeletedError";
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;

  const rl = await checkRateLimit(`ai:compact:${userId}`, 15, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Try again later." },
      { status: 429, headers: rateLimitHeaders(rl, 15) }
    );
  }

  let body: z.infer<typeof compactRequestSchema> = {};
  try {
    const rawText = await req.text();
    if (rawText.trim()) {
      body = compactRequestSchema.parse(JSON.parse(rawText));
    }
  } catch (err) {
    const message =
      err instanceof z.ZodError ? err.issues[0].message : "Invalid request body";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const { id } = await context.params;

  const conv = await prisma.conversation.findFirst({
    where: { id, userId },
    select: { id: true, agentId: true, agentName: true },
  });
  if (!conv) {
    return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  }

  await recoverConversation(conv.id);

  // Share the same active registration as chat generation so sends and
  // compactions cannot overlap and stop can cancel manual compaction.
  const controller = registerActiveGeneration(conv.id, {
    phase: "compacting",
    pending: null,
  });
  if (!controller) {
    return NextResponse.json(
      { error: "A response or compaction is already running for this conversation" },
      { status: 409 }
    );
  }

  try {
    const [messages, compactions] = await Promise.all([
      prisma.conversationMessage.findMany({
        where: { conversationId: conv.id },
        orderBy: { seq: "asc" },
        select: {
          id: true,
          seq: true,
          role: true,
          status: true,
          parts: true,
          modelId: true,
          effort: true,
          createdAt: true,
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
    ]);

    if (messages.some((m) => m.status === "awaiting_approval")) {
      return NextResponse.json(
        { error: "Cannot compact while a reply is waiting for approval." },
        { status: 409 }
      );
    }

    const effectiveAgent = await loadConversationAgent({
      userId,
      agentId: conv.agentId,
      agentName: conv.agentName,
    });
    const lastReplyForModel = [...messages]
      .reverse()
      .find((m) => m.role === "assistant");

    let resolved;
    try {
      resolved = await resolveChatModelWithPrecedence(userId, {
        conversationId: conv.id,
        manualModelId: body.modelId,
        manualEffort: body.effort,
        lastReply: lastReplyForModel
          ? {
              modelId: lastReplyForModel.modelId,
              effort: lastReplyForModel.effort,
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

    const effectiveCompaction = selectEffectiveCompaction(
      compactions.map((c) => ({
        id: c.id,
        throughMessageId: c.throughMessageId,
        throughSeq: c.throughMessage.seq,
        summary: c.summary,
        createdAt: c.createdAt,
      })),
      Infinity
    );

    const budgetMessages = messages.map((m) => ({
      ...m,
      role: m.role as "user" | "assistant",
    }));
    const plan = planCompactionRange({
      messages: budgetMessages,
      effectiveCompaction,
      contextLength: resolved.record.contextLength,
    });

    if (!plan.canCompact || !plan.throughMessageId || plan.throughSeq === null) {
      return NextResponse.json(
        { error: "Nothing to compact in this conversation" },
        { status: 400 }
      );
    }

    const lastAssistant = [...budgetMessages]
      .reverse()
      .find((m) => m.role === "assistant");

    let result;
    try {
      result = await runCompaction({
        userId,
        conversationId: conv.id,
        selectedModelId: resolved.record.id,
        selectedContextLength: resolved.record.contextLength,
        lastReplyModelId: lastAssistant?.modelId ?? null,
        previousSummary: effectiveCompaction?.summary ?? null,
        messages: plan.compactableMessages,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        markActiveCompactionCancelled(conv.id, controller);
        return NextResponse.json(
          { error: "Compaction cancelled", code: "compaction_cancelled" },
          { status: 409 }
        );
      }
      const planResponse = planErrorResponse(err);
      if (planResponse) return planResponse;
      console.error("[Compact] Manual compaction failed:", err);
      const msg =
        err instanceof Error ? err.message : "Failed to compact conversation";
      return NextResponse.json({ error: msg }, { status: 500 });
    }

    if (controller.signal.aborted) {
      markActiveCompactionCancelled(conv.id, controller);
      return NextResponse.json(
        { error: "Compaction cancelled", code: "compaction_cancelled" },
        { status: 409 }
      );
    }

    const saved = await prisma.$transaction(async (tx) => {
      const stillExists = await tx.conversation.findUnique({
        where: { id: conv.id },
        select: { id: true },
      });
      if (!stillExists) {
        throw new ConversationDeletedError();
      }
      return tx.conversationCompaction.create({
        data: {
          conversationId: conv.id,
          throughMessageId: plan.throughMessageId!,
          summary: result.summary,
          modelId: result.modelId,
          modelLabel: result.modelLabel,
          effort: result.effort,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          reasoningTokens: result.reasoningTokens,
        },
        select: {
          id: true,
          throughMessageId: true,
          summary: true,
          modelLabel: true,
          effort: true,
          inputTokens: true,
          outputTokens: true,
          reasoningTokens: true,
          createdAt: true,
        },
      });
    });

    return NextResponse.json({
      data: {
        ...saved,
        throughSeq: plan.throughSeq,
      },
    });
  } catch (err) {
    if (err instanceof ConversationDeletedError) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    if (controller.signal.aborted) {
      markActiveCompactionCancelled(conv.id, controller);
      return NextResponse.json(
        { error: "Compaction cancelled", code: "compaction_cancelled" },
        { status: 409 }
      );
    }
    const planResponse = planErrorResponse(err);
    if (planResponse) return planResponse;
    console.error("[Compact] Error compacting conversation:", err);
    const msg =
      err instanceof Error ? err.message : "Failed to compact conversation";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    unregisterActiveGeneration(conv.id, controller);
  }
}
