import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";
import { completePlanSignIn } from "@/lib/ai/chatgpt-plan/service";

const callbackSchema = z.object({
  url: z.string().trim().min(1, "Paste the callback URL").max(8192),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rl = await checkRateLimit(`ai:plan:callback:${session.user.id}`, 20, 60);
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
  let body: z.infer<typeof callbackSchema>;
  try {
    body = callbackSchema.parse(await req.json());
  } catch (error) {
    const message =
      error instanceof z.ZodError
        ? error.issues[0].message
        : "Invalid request body";
    return NextResponse.json({ error: message }, { status: 400 });
  }
  try {
    const result = await completePlanSignIn(session.user.id, provider.id, body.url);
    return NextResponse.json({ data: { connected: true, ...result } });
  } catch (error) {
    const planResponse = planErrorResponse(error);
    if (planResponse) return planResponse;
    console.error("Complete ChatGPT plan sign-in error:", error);
    return NextResponse.json(
      { error: "Could not complete ChatGPT plan sign-in" },
      { status: 500 }
    );
  }
}
