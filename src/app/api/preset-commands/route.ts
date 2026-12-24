import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import {
  PresetCommandDuplicateError,
  PresetCommandLimitError,
  createPresetCommand,
  createPresetCommandSchema,
  listPresetCommands,
} from "@/lib/ai/preset-commands";

export async function GET(): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const commands = await listPresetCommands(session.user.id);
    return NextResponse.json({ data: commands });
  } catch (error) {
    console.error("List preset commands error:", error);
    return NextResponse.json(
      { error: "Failed to load preset commands" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  let data: z.infer<typeof createPresetCommandSchema>;
  try {
    data = createPresetCommandSchema.parse(raw);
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
    const created = await createPresetCommand(session.user.id, data);
    return NextResponse.json({ data: created }, { status: 201 });
  } catch (error) {
    if (error instanceof PresetCommandLimitError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof PresetCommandDuplicateError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error("Create preset command error:", error);
    return NextResponse.json(
      { error: "Failed to create preset command" },
      { status: 500 }
    );
  }
}
