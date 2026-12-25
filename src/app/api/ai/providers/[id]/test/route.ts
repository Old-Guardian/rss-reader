import { NextRequest, NextResponse } from "next/server";
import { generateText } from "ai";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { getLanguageModel } from "@/lib/ai/registry";
import { resolveEffectiveProviderKind } from "@/lib/ai/legacy-migration";
import { effortToProviderOptions, outputTokenLimit, resolveEffort } from "@/lib/ai/effort";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";

const testSchema = z.object({
  modelId: z.string().trim().min(1).optional(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const rl = await checkRateLimit(`ai:test:${session.user.id}`, 10, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Try again later." },
      { status: 429, headers: rateLimitHeaders(rl, 10) }
    );
  }

  const { id } = await context.params;

  try {
    const provider = await prisma.aIProvider.findFirst({
      where: { id, userId: session.user.id },
      include: { models: { orderBy: { createdAt: "asc" } } },
    });
    if (!provider) {
      return NextResponse.json({ error: "Provider not found" }, { status: 404 });
    }

    const body = await req.json().catch(() => ({}));
    const parsed = testSchema.parse(body);

    const modelId = parsed.modelId || provider.models[0]?.modelId;
    if (!modelId) {
      return NextResponse.json(
        { error: "Enable or specify a model before testing" },
        { status: 400 }
      );
    }

    const modelRecord = provider.models.find((m) => m.modelId === modelId);
    const languageModel = await getLanguageModel(provider, modelId);
    const effectiveKind = await resolveEffectiveProviderKind(provider);

    const effort = modelRecord ? resolveEffort(modelRecord, modelRecord.defaultEffort) : null;
    const providerOptions = modelRecord
      ? effortToProviderOptions(effectiveKind, modelRecord, effort)
      : undefined;

    const startTime = Date.now();
    const result = await generateText({
      model: languageModel,
      instructions: "You are a helpful assistant. Respond briefly.",
      prompt: "Say hello in one sentence and confirm you are working.",
      maxOutputTokens: outputTokenLimit(
        effectiveKind,
        64,
        effort,
        modelRecord?.maxOutput
      ),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...(providerOptions ? { providerOptions: providerOptions as any } : {}),
      abortSignal: AbortSignal.timeout(30_000),
    });
    const responseTime = Date.now() - startTime;
    const text = result.text?.trim();

    if (!text) {
      return NextResponse.json(
        { error: "Model returned an empty response. Check your API key and model ID." },
        { status: 502 }
      );
    }

    return NextResponse.json({
      data: {
        success: true,
        model: modelId,
        responseTime,
        responsePreview: text.slice(0, 200),
      },
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    const planResponse = planErrorResponse(error);
    if (planResponse) return planResponse;
    const msg = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: `Test failed: ${msg}` }, { status: 502 });
  }
}
