import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  abortActiveGeneration,
  getActiveConversationActivity,
} from "@/lib/ai/conversation/active";
import {
  estimateMessageTokens,
  estimateTokens,
  isStoredToolResultPart,
  selectEffectiveCompaction,
  summarizeToolOutputForClient,
} from "@/lib/ai/conversation/budget";
import { getToolDefinition } from "@/lib/ai/tools/registry";
import { recoverConversation } from "@/lib/ai/conversation/recovery";
import { agentDisplay, loadConversationAgent } from "@/lib/ai/agents";

const renameSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(120),
});

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;

  try {
    const owned = await prisma.conversation.findFirst({
      where: { id, userId: session.user.id },
      select: { id: true },
    });
    if (!owned) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    // Recover interrupted approvals/generations and expire stale streaming
    // segments (never an active in-process generation).
    await recoverConversation(owned.id);

    const conv = await prisma.conversation.findFirst({
      where: { id, userId: session.user.id },
      select: {
        id: true,
        title: true,
        agentId: true,
        agentName: true,
        createdAt: true,
        lastMessageAt: true,
        contextItems: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            messageId: true,
            kind: true,
            articleId: true,
            title: true,
            url: true,
            sourceName: true,
            estimatedTokens: true,
            createdAt: true,
          },
        },
        messages: {
          orderBy: { seq: "asc" },
          select: {
            id: true,
            seq: true,
            role: true,
            parts: true,
            status: true,
            error: true,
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
            createdAt: true,
            toolApprovals: {
              orderBy: { order: "asc" },
              select: {
                id: true,
                messageId: true,
                toolCallId: true,
                toolName: true,
                preview: true,
                order: true,
                status: true,
                error: true,
                createdAt: true,
                answeredAt: true,
              },
            },
          },
        },
        compactions: {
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
            throughMessage: { select: { seq: true } },
          },
        },
      },
    });

    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const effectiveAgent = await loadConversationAgent({
      userId: session.user.id,
      agentId: conv.agentId,
      agentName: conv.agentName,
    });

    // Lazily backfill estimatedTokens for legacy context items without loading
    // item contents on normal polls.
    const missingTokenIds = conv.contextItems
      .filter((item) => item.estimatedTokens === null)
      .map((item) => item.id);

    if (missingTokenIds.length > 0) {
      const contents = await prisma.conversationContextItem.findMany({
        where: { id: { in: missingTokenIds }, conversationId: conv.id },
        select: { id: true, content: true },
      });
      const computed = contents.map((row) => ({
        id: row.id,
        estimatedTokens: estimateTokens(row.content),
      }));
      if (computed.length > 0) {
        await prisma.$transaction(
          computed.map((row) =>
            prisma.conversationContextItem.update({
              where: { id: row.id },
              data: { estimatedTokens: row.estimatedTokens },
            })
          )
        );
        const byId = new Map(computed.map((r) => [r.id, r.estimatedTokens]));
        for (const item of conv.contextItems) {
          const val = byId.get(item.id);
          if (val !== undefined) item.estimatedTokens = val;
        }
      }
    }

    const effective = selectEffectiveCompaction(
      conv.compactions.map((c) => ({
        id: c.id,
        throughMessageId: c.throughMessageId,
        throughSeq: c.throughMessage.seq,
        summary: c.summary,
        modelLabel: c.modelLabel,
        effort: c.effort,
        inputTokens: c.inputTokens,
        outputTokens: c.outputTokens,
        reasoningTokens: c.reasoningTokens,
        createdAt: c.createdAt,
      })),
      Infinity
    );

    const activity = getActiveConversationActivity(conv.id);

    const projectedMessages = conv.messages.map((m) => {
      const { toolApprovals, ...restMsg } = m;
      const approvals = toolApprovals.map((a) => ({
        id: a.id,
        messageId: a.messageId,
        toolCallId: a.toolCallId,
        toolName: a.toolName,
        preview: a.preview,
        order: a.order,
        status: a.status,
        error: a.error,
        createdAt: a.createdAt,
        answeredAt: a.answeredAt,
        auto: a.answeredAt === null && a.status !== "pending",
      }));
      const hasExecutedActions = toolApprovals.some(
        (a) =>
          (a.status === "done" || a.status === "unknown") &&
          getToolDefinition(a.toolName)?.kind === "action"
      );
      if (!Array.isArray(restMsg.parts)) {
        return { ...restMsg, approvals, hasExecutedActions };
      }
      const parts = restMsg.parts.map((part) => {
        if (isStoredToolResultPart(part) && !part.isError) {
          return {
            ...(part as Record<string, unknown>),
            output: summarizeToolOutputForClient(part.toolName, part.output),
          };
        }
        // Strip internal provider metadata from client responses to keep polls lean.
        if (part && typeof part === "object" && "providerMetadata" in part) {
          const rest = { ...(part as Record<string, unknown>) };
          delete rest.providerMetadata;
          return rest;
        }
        return part;
      });
      return {
        ...restMsg,
        parts,
        approvals,
        hasExecutedActions,
        estimatedTokens: estimateMessageTokens(restMsg.parts),
      };
    });

    return NextResponse.json({
      data: {
        id: conv.id,
        title: conv.title,
        agent: agentDisplay(effectiveAgent),
        createdAt: conv.createdAt,
        lastMessageAt: conv.lastMessageAt,
        contextItems: conv.contextItems.map((item) => ({
          ...item,
          estimatedTokens: item.estimatedTokens ?? 0,
        })),
        messages: projectedMessages,
        compaction: effective,
        activity,
      },
    });
  } catch (error) {
    console.error("Get conversation error:", error);
    return NextResponse.json(
      { error: "Failed to load conversation" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;

  try {
    const body = await req.json();
    const parsed = renameSchema.parse(body);

    const existing = await prisma.conversation.findFirst({
      where: { id, userId: session.user.id },
      select: { id: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const updated = await prisma.conversation.update({
      where: { id: existing.id },
      data: { title: parsed.title },
      select: { id: true, title: true, lastMessageAt: true },
    });

    return NextResponse.json({ data: updated });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    console.error("Rename conversation error:", error);
    return NextResponse.json(
      { error: "Failed to rename conversation" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;

  try {
    const existing = await prisma.conversation.findFirst({
      where: { id, userId: session.user.id },
      select: { id: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    abortActiveGeneration(existing.id);
    await prisma.conversation.delete({ where: { id: existing.id } });
    return NextResponse.json({ data: { deleted: true } });
  } catch (error) {
    console.error("Delete conversation error:", error);
    return NextResponse.json(
      { error: "Failed to delete conversation" },
      { status: 500 }
    );
  }
}
