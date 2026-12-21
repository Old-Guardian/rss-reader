import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function GET(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const articleId = req.nextUrl.searchParams.get("articleId")?.trim() || null;

  try {
    const conversations = await prisma.conversation.findMany({
      where: { userId: session.user.id },
      orderBy: { lastMessageAt: "desc" },
      take: 100,
      select: {
        id: true,
        title: true,
        createdAt: true,
        lastMessageAt: true,
        contextItems: articleId
          ? {
              where: { articleId },
              select: { id: true },
              take: 1,
            }
          : false,
      },
    });

    return NextResponse.json({
      data: conversations.map((c) => ({
        id: c.id,
        title: c.title,
        createdAt: c.createdAt,
        lastMessageAt: c.lastMessageAt,
        referencesArticle: articleId ? c.contextItems.length > 0 : false,
      })),
    });
  } catch (error) {
    console.error("List conversations error:", error);
    return NextResponse.json(
      { error: "Failed to load conversations" },
      { status: 500 }
    );
  }
}
