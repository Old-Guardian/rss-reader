import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ensureRegistry } from "@/lib/ai/legacy-migration";
import {
  serializeAgent,
  updateAgentSchema,
} from "@/lib/ai/agent-validation";

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;
  const { id } = await context.params;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  let data: z.infer<typeof updateAgentSchema>;
  try {
    data = updateAgentSchema.parse(raw);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message ?? "Invalid agent data" },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: "Invalid agent data" }, { status: 400 });
  }

  try {
    const existing = await prisma.agent.findFirst({
      where: { id, userId },
      select: { id: true, modelId: true, effort: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    }

    await ensureRegistry(userId);
    if (data.modelId && data.modelId !== existing.modelId) {
      const model = await prisma.aIModel.findFirst({
        where: { id: data.modelId, provider: { userId } },
        select: { id: true },
      });
      if (!model) {
        return NextResponse.json(
          { error: "The selected model was not found" },
          { status: 400 }
        );
      }
    }

    const nextModelId =
      data.modelId !== undefined ? data.modelId : existing.modelId;
    let nextEffort = data.effort !== undefined ? data.effort : existing.effort;
    if (!nextModelId) nextEffort = null;
    if (data.modelId === null) nextEffort = null;

    const updated = await prisma.agent.update({
      where: { id: existing.id },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.icon !== undefined && { icon: data.icon }),
        ...(data.prompt !== undefined && { prompt: data.prompt }),
        ...(data.modelId !== undefined && { modelId: data.modelId }),
        effort: nextEffort,
        ...(data.tools !== undefined && { tools: data.tools }),
        ...(data.starterPrompts !== undefined && {
          starterPrompts: data.starterPrompts,
        }),
      },
    });
    return NextResponse.json({ data: serializeAgent(updated) });
  } catch (error) {
    console.error("Update agent error:", error);
    return NextResponse.json({ error: "Failed to update agent" }, { status: 500 });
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
  const userId = session.user.id;
  const { id } = await context.params;

  try {
    const existing = await prisma.agent.findFirst({
      where: { id, userId },
      select: { id: true, name: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    }

    await prisma.$transaction(async (tx) => {
      await tx.conversation.updateMany({
        where: { agentId: existing.id, userId },
        data: { agentName: existing.name, agentId: null },
      });
      await tx.agent.delete({ where: { id: existing.id } });
    });

    return NextResponse.json({ data: { deleted: true } });
  } catch (error) {
    console.error("Delete agent error:", error);
    return NextResponse.json({ error: "Failed to delete agent" }, { status: 500 });
  }
}
