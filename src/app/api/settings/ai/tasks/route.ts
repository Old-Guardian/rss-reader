import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { AI_TASKS, type AITask } from "@/lib/ai/registry";
import { ensureRegistry } from "@/lib/ai/legacy-migration";
import { TASK_INSTRUCTIONS_MAX } from "@/lib/ai/task-instructions-shared";

const taskSchema = z.enum([
  "chat",
  "summary",
  "translation",
  "briefing",
  "suggestions",
]);

const updateTasksSchema = z.object({
  tasks: z.array(
    z.object({
      task: taskSchema,
      modelId: z.string().min(1).nullable(),
      effort: z.enum(["off", "low", "medium", "high"]).nullable(),
      instructions: z
        .string()
        .max(
          TASK_INSTRUCTIONS_MAX,
          `Additional instructions must be at most ${TASK_INSTRUCTIONS_MAX} characters`
        )
        .optional(),
    })
  ),
});

function formatTasks(
  rows: Array<{
    task: string;
    modelId: string | null;
    effort: string | null;
    instructions: string;
  }>
): Array<{
  task: AITask;
  modelId: string | null;
  effort: string | null;
  instructions: string;
}> {
  const byTask = new Map(rows.map((r) => [r.task, r]));
  return AI_TASKS.map((task) => {
    const row = byTask.get(task);
    return {
      task,
      modelId: row?.modelId ?? null,
      effort: row?.effort ?? null,
      instructions: row?.instructions ?? "",
    };
  });
}

export async function GET(): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    await ensureRegistry(session.user.id);
    const rows = await prisma.aITaskSetting.findMany({
      where: { userId: session.user.id },
      select: {
        task: true,
        modelId: true,
        effort: true,
        instructions: true,
      },
    });
    return NextResponse.json({ data: formatTasks(rows) });
  } catch (error) {
    console.error("Get AI task settings error:", error);
    return NextResponse.json(
      { error: "Failed to load task settings" },
      { status: 500 }
    );
  }
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const userId = session.user.id;
    const body = await req.json();
    const parsed = updateTasksSchema.parse(body);

    if (parsed.tasks.some((t) => t.task === "chat" && t.instructions?.trim())) {
      return NextResponse.json(
        {
          error:
            "Additional instructions are not available for Chat; use Custom instructions instead.",
        },
        { status: 400 }
      );
    }

    const modelIds = [
      ...new Set(
        parsed.tasks.map((t) => t.modelId).filter((id): id is string => Boolean(id))
      ),
    ];

    if (modelIds.length > 0) {
      const ownedModels = await prisma.aIModel.findMany({
        where: { id: { in: modelIds }, provider: { userId } },
        select: { id: true },
      });
      if (ownedModels.length !== modelIds.length) {
        return NextResponse.json(
          { error: "One or more selected models were not found" },
          { status: 400 }
        );
      }
    }

    await prisma.$transaction(
      parsed.tasks.map((t) =>
        prisma.aITaskSetting.upsert({
          where: { userId_task: { userId, task: t.task } },
          create: {
            userId,
            task: t.task,
            modelId: t.modelId,
            effort: t.effort,
            instructions: t.instructions ?? "",
          },
          update: {
            modelId: t.modelId,
            effort: t.effort,
            ...(t.instructions !== undefined && { instructions: t.instructions }),
          },
        })
      )
    );

    const rows = await prisma.aITaskSetting.findMany({
      where: { userId },
      select: { task: true, modelId: true, effort: true, instructions: true },
    });
    return NextResponse.json({ data: formatTasks(rows) });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    console.error("Update AI task settings error:", error);
    return NextResponse.json(
      { error: "Failed to update task settings" },
      { status: 500 }
    );
  }
}
