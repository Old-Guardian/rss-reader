import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";
import { startPlanSignIn } from "@/lib/ai/chatgpt-plan/service";

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rl = await checkRateLimit(`ai:plan:authorize:${session.user.id}`, 10, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Try again later." },
      { status: 429, headers: rateLimitHeaders(rl, 10) }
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
    const started = await startPlanSignIn(session.user.id, provider.id);
    return NextResponse.json({
      data: {
        url: `/api/ai/providers/${provider.id}/plan/open`,
        expiresAt: started.expiresAt,
      },
    });
  } catch (error) {
    const planResponse = planErrorResponse(error);
    if (planResponse) return planResponse;
    console.error("Start ChatGPT plan sign-in error:", error);
    return NextResponse.json(
      { error: "Could not start ChatGPT plan sign-in" },
      { status: 500 }
    );
  }
}
