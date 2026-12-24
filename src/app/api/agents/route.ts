import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ensureRegistry } from "@/lib/ai/legacy-migration";
import { ALL_TOOL_NAMES } from "@/lib/ai/tools/catalog";
import { AGENT_MAX_PER_USER } from "@/lib/ai/agents-shared";
import {
  createAgentSchema,
  serializeAgent,
} from "@/lib/ai/agent-validation";

async function ownsModel(userId: string, modelId: string): Promise<boolean> {
  const model = await prisma.aIModel.findFirst({
    where: { id: modelId, provider: { userId } },
    select: { id: true },
  });
  return Boolean(model);
}

export async function GET(): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const agents = await prisma.agent.findMany({
      where: { userId: session.user.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return NextResponse.json({ data: agents.map(serializeAgent) });
  } catch (error) {
    console.error("List agents error:", error);
    return NextResponse.json({ error: "Failed to load agents" }, { status: 500 });
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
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

  let data: z.infer<typeof createAgentSchema>;
  try {
    data = createAgentSchema.parse(raw);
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
    await ensureRegistry(userId);

    if (data.modelId && !(await ownsModel(userId, data.modelId))) {
      return NextResponse.json(
        { error: "The selected model was not found" },
        { status: 400 }
      );
    }

    const count = await prisma.agent.count({ where: { userId } });
    if (count >= AGENT_MAX_PER_USER) {
      return NextResponse.json(
        { error: `You can have at most ${AGENT_MAX_PER_USER} agents.` },
        { status: 400 }
      );
    }

    const created = await prisma.agent.create({
      data: {
        userId,
        name: data.name,
        icon: data.icon,
        prompt: data.prompt,
        modelId: data.modelId ?? null,
        effort: data.modelId ? data.effort ?? null : null,
        tools: data.tools ?? [...ALL_TOOL_NAMES],
        starterPrompts: data.starterPrompts,
      },
    });
    return NextResponse.json({ data: serializeAgent(created) }, { status: 201 });
  } catch (error) {
    console.error("Create agent error:", error);
    return NextResponse.json({ error: "Failed to create agent" }, { status: 500 });
  }
}
