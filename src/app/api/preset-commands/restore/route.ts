import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  PresetCommandLimitError,
  restoreBuiltInPresetCommands,
} from "@/lib/ai/preset-commands";

export async function POST(): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await restoreBuiltInPresetCommands(session.user.id);
    return NextResponse.json({ data: result });
  } catch (error) {
    if (error instanceof PresetCommandLimitError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Restore preset commands error:", error);
    return NextResponse.json(
      { error: "Failed to restore built-in commands" },
      { status: 500 }
    );
  }
}
