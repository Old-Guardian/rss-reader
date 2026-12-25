import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";
import { setPlanScheduledUse } from "@/lib/ai/chatgpt-plan/service";

const scheduledUseSchema = z.object({
  allowed: z.boolean(),
});

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rl = await checkRateLimit(
    `ai:plan:scheduled-use:${session.user.id}`,
    20,
    60
  );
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
  let parsed: z.infer<typeof scheduledUseSchema>;
  try {
    parsed = scheduledUseSchema.parse(await req.json());
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  try {
    const scheduledUseAllowed = await setPlanScheduledUse(
      session.user.id,
      provider.id,
      parsed.allowed
    );
    return NextResponse.json({ data: { scheduledUseAllowed } });
  } catch (error) {
    const planResponse = planErrorResponse(error);
    if (planResponse) return planResponse;
    console.error("Update ChatGPT plan scheduled use error:", error);
    return NextResponse.json(
      { error: "Could not update scheduled briefing setting" },
      { status: 500 }
    );
  }
}
