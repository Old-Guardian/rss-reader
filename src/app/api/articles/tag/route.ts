import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  LibraryActionError,
  setTagOnArticles,
} from "@/lib/library-actions";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;

  try {
    const body = await req.json();
    const articleId = typeof body?.articleId === "string" ? body.articleId : "";
    const action = body?.action === "remove" ? "remove" : "add";
    const tagId = typeof body?.tagId === "string" ? body.tagId : "";
    const tagName = typeof body?.tagName === "string" ? body.tagName.trim().slice(0, 50) : "";

    if (!articleId) {
      return NextResponse.json({ error: "articleId is required" }, { status: 400 });
    }

    await setTagOnArticles({
      userId,
      articleIds: [articleId],
      ...(tagId ? { tagId } : {}),
      ...(!tagId ? { tagName } : {}),
      operation: action,
    });

    const tags = await prisma.articleTag.findMany({
      where: { articleId },
      select: { tag: { select: { id: true, name: true, color: true } } },
    });

    return NextResponse.json({ data: { tags: tags.map((t) => t.tag) } });
  } catch (error) {
    if (error instanceof LibraryActionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Tag article error:", error);
    return NextResponse.json({ error: "Failed to update tags" }, { status: 500 });
  }
}
