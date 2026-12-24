import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { LibraryActionError, subscribeFeed } from "@/lib/library-actions";
import { z } from "zod";

const addFeedSchema = z.object({
  url: z.string().url("Please enter a valid URL"),
  categoryIds: z.array(z.string()).optional(),
});

// GET /api/feeds
export async function GET(): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const feeds = await prisma.feed.findMany({
      where: { userId: session.user.id, isSystem: false },
      include: {
        categories: {
          include: {
            category: {
              select: { id: true, name: true, slug: true, icon: true, color: true },
            },
          },
        },
        _count: { select: { articles: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    const formatted = feeds.map((feed: (typeof feeds)[number]) => ({
      ...feed,
      categories: feed.categories.map((fc: (typeof feed.categories)[number]) => fc.category),
    }));

    return NextResponse.json({ data: formatted });
  } catch (error) {
    console.error("Failed to fetch feeds:", error);
    return NextResponse.json({ error: "Failed to fetch feeds" }, { status: 500 });
  }
}

// POST /api/feeds
export async function POST(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const { url, categoryIds } = addFeedSchema.parse(body);

    const feed = await subscribeFeed(session.user.id, url, categoryIds);
    return NextResponse.json({ data: feed }, { status: 201 });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.issues[0].message }, { status: 400 });
    }
    if (error instanceof LibraryActionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Failed to add feed:", error);
    return NextResponse.json({ error: "Failed to add feed. Please check the URL." }, { status: 500 });
  }
}
