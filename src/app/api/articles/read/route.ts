import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { LibraryActionError, setArticleReadState } from "@/lib/library-actions";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;

  try {
    const { articleId, articleIds } = await req.json();

    // Bulk form: mark an explicit list of article ids.
    if (Array.isArray(articleIds)) {
      const ids = articleIds.filter((id: unknown): id is string => typeof id === "string").slice(0, 1000);
      const result = await setArticleReadState(userId, ids, true, {
        ignoreMissing: true,
      });
      return NextResponse.json({ data: { read: true, marked: result.count } });
    }

    if (!articleId) {
      return NextResponse.json({ error: "articleId is required" }, { status: 400 });
    }

    await setArticleReadState(userId, [articleId], true);
    return NextResponse.json({ data: { read: true } });
  } catch (error) {
    if (error instanceof LibraryActionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Failed to mark as read:", error);
    return NextResponse.json({ error: "Failed to mark as read" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;

  try {
    const { articleId } = await req.json();
    if (!articleId) {
      return NextResponse.json({ error: "articleId is required" }, { status: 400 });
    }

    await setArticleReadState(userId, [articleId], false);
    return NextResponse.json({ data: { read: false } });
  } catch (error) {
    if (error instanceof LibraryActionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Failed to mark as unread:", error);
    return NextResponse.json({ error: "Failed to mark as unread" }, { status: 500 });
  }
}
