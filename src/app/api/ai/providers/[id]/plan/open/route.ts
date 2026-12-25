import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";
import { buildPendingAuthorizeUrl } from "@/lib/ai/chatgpt-plan/service";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rl = await checkRateLimit(`ai:plan:open:${session.user.id}`, 20, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Try again later." },
      { status: 429, headers: rateLimitHeaders(rl, 20) }
    );
  }
  const { id } = await context.params;
  const provider = await prisma.aIProvider.findFirst({
    where: { id, userId: session.user.id, kind: CHATGPT_PLAN_KIND },
    select: { id: true },
  });
  if (!provider) {
    return NextResponse.json({ error: "Provider not found" }, { status: 404 });
  }
  try {
    const url = await buildPendingAuthorizeUrl(session.user.id, provider.id);
    if (!url) {
      return NextResponse.json(
        {
          error:
            "This sign-in attempt expired or was already used. Go back to Settings → AI and start again.",
          code: "expired",
        },
        { status: 410 }
      );
    }
    const response = NextResponse.redirect(url, 302);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    const planResponse = planErrorResponse(error);
    if (planResponse) return planResponse;
    console.error("Open ChatGPT plan sign-in error:", error);
    return NextResponse.json(
      { error: "Could not open the ChatGPT sign-in page" },
      { status: 500 }
    );
  }
}
