import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  LibraryActionError,
  setArticleBookmarks,
  toggleArticleBookmark,
} from "@/lib/library-actions";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;

  try {
    const { articleId, bookmarked } = await req.json();
    if (!articleId) {
      return NextResponse.json({ error: "articleId is required" }, { status: 400 });
    }

    // Explicit form: set the desired state (idempotent), so a client whose
    // view is stale can't flip the bookmark the wrong way.
    if (typeof bookmarked === "boolean") {
      await setArticleBookmarks(userId, [articleId], bookmarked);
      return NextResponse.json({ data: { bookmarked } });
    }

    const result = await toggleArticleBookmark(userId, articleId);
    if (result.created) {
      return NextResponse.json({ data: { bookmarked: true } }, { status: 201 });
    }
    return NextResponse.json({ data: { bookmarked: result.bookmarked } });
  } catch (error) {
    if (error instanceof LibraryActionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Failed to toggle bookmark:", error);
    return NextResponse.json({ error: "Failed to toggle bookmark" }, { status: 500 });
  }
}
