import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { stopActiveGeneration } from "@/lib/ai/conversation/active";

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;

  try {
    const conv = await prisma.conversation.findFirst({
      where: { id, userId: session.user.id },
      select: { id: true },
    });
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const stopped = await stopActiveGeneration(conv.id);
    return NextResponse.json({ data: { stopped } });
  } catch (error) {
    console.error("Stop conversation error:", error);
    return NextResponse.json(
      { error: "Failed to stop generation" },
      { status: 500 }
    );
  }
}
