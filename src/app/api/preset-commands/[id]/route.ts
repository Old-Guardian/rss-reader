import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  PresetCommandDuplicateError,
  deletePresetCommand,
  ensurePresetCommands,
  updatePresetCommand,
  updatePresetCommandSchema,
} from "@/lib/ai/preset-commands";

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

  let data: z.infer<typeof updatePresetCommandSchema>;
  try {
    data = updatePresetCommandSchema.parse(raw);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message ?? "Invalid command data" },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: "Invalid command data" }, { status: 400 });
  }

  try {
    const owned = await prisma.presetCommand.findFirst({
      where: { id, userId },
      select: { id: true },
    });
    if (!owned) {
      return NextResponse.json({ error: "Preset command not found" }, { status: 404 });
    }
    await ensurePresetCommands(userId);
    const updated = await updatePresetCommand(userId, id, data);
    if (!updated) {
      return NextResponse.json({ error: "Preset command not found" }, { status: 404 });
    }
    return NextResponse.json({ data: updated });
  } catch (error) {
    if (error instanceof PresetCommandDuplicateError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error("Update preset command error:", error);
    return NextResponse.json(
      { error: "Failed to update preset command" },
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
  const userId = session.user.id;
  const { id } = await context.params;

  try {
    const owned = await prisma.presetCommand.findFirst({
      where: { id, userId },
      select: { id: true },
    });
    if (!owned) {
      return NextResponse.json({ error: "Preset command not found" }, { status: 404 });
    }
    await ensurePresetCommands(userId);
    const deleted = await deletePresetCommand(userId, id);
    if (!deleted) {
      return NextResponse.json({ error: "Preset command not found" }, { status: 404 });
    }
    return NextResponse.json({ data: { deleted: true } });
  } catch (error) {
    console.error("Delete preset command error:", error);
    return NextResponse.json(
      { error: "Failed to delete preset command" },
      { status: 500 }
    );
  }
}
