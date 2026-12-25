import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { lookupCapabilities, type ProviderKind } from "@/lib/ai/catalog";
import { resolveServerCredentials } from "@/lib/ai/legacy-migration";
import { effectiveProviderKind } from "@/lib/ai/provider-kind";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";
import { getPlanModelForUser } from "@/lib/ai/chatgpt-plan/service";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { effortSchema, reasoningStyleSchema } from "../../helpers";

const createModelSchema = z.object({
  modelId: z.string().trim().min(1, "Model ID is required").max(200),
  displayName: z.string().trim().max(120).optional().nullable(),
  contextLength: z.number().int().positive().max(10_000_000).optional().nullable(),
  maxOutput: z.number().int().positive().max(10_000_000).optional().nullable(),
  reasoningStyle: reasoningStyleSchema.optional(),
  effortValues: z.array(z.string()).optional(),
  supportsTools: z.boolean().optional(),
  defaultEffort: effortSchema.optional(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id: providerId } = await context.params;

  try {
    const provider = await prisma.aIProvider.findFirst({
      where: { id: providerId, userId: session.user.id },
    });
    if (!provider) {
      return NextResponse.json({ error: "Provider not found" }, { status: 404 });
    }

    const body = await req.json();
    const parsed = createModelSchema.parse(body);

    const existing = await prisma.aIModel.findUnique({
      where: { providerId_modelId: { providerId, modelId: parsed.modelId } },
    });
    if (existing) {
      return NextResponse.json(
        { error: "This model is already enabled for this provider" },
        { status: 409 }
      );
    }

    if (provider.kind === CHATGPT_PLAN_KIND) {
      if (
        parsed.contextLength !== undefined ||
        parsed.maxOutput !== undefined ||
        parsed.reasoningStyle !== undefined ||
        parsed.effortValues !== undefined ||
        parsed.supportsTools !== undefined
      ) {
        return NextResponse.json(
          {
            error:
              "ChatGPT plan models take their context length, tools and reasoning levels from the plan and catalog.",
          },
          { status: 400 }
        );
      }
      const rl = await checkRateLimit(`ai:models:${session.user.id}`, 20, 60);
      if (!rl.allowed) {
        return NextResponse.json(
          { error: "Rate limit exceeded. Try again later." },
          { status: 429, headers: rateLimitHeaders(rl, 20) }
        );
      }
      try {
        const { planModel, capabilities } = await getPlanModelForUser(
          session.user.id,
          providerId,
          parsed.modelId
        );
        const created = await prisma.aIModel.create({
          data: {
            providerId,
            modelId: parsed.modelId,
            displayName: parsed.displayName || planModel.displayName,
            contextLength: capabilities.contextLength,
            maxOutput: capabilities.maxOutput,
            reasoningStyle: capabilities.reasoningStyle,
            effortValues: capabilities.effortValues,
            supportsTools: capabilities.supportsTools,
            capabilitySource: "plan",
            defaultEffort: parsed.defaultEffort ?? capabilities.defaultEffort,
            available: true,
          },
        });
        return NextResponse.json(
          { data: { ...created, matchedCatalog: true } },
          { status: 201 }
        );
      } catch (error) {
        const planResponse = planErrorResponse(error);
        if (planResponse) return planResponse;
        throw error;
      }
    }

    let lookupBaseUrl = provider.baseUrl;
    if (provider.source === "server" && provider.kind === "openai") {
      const creds = await resolveServerCredentials("openai");
      lookupBaseUrl = creds.baseUrl;
    }

    const hasManualOverrides =
      parsed.contextLength !== undefined ||
      parsed.maxOutput !== undefined ||
      parsed.reasoningStyle !== undefined ||
      parsed.effortValues !== undefined ||
      parsed.supportsTools !== undefined;

    const caps = await lookupCapabilities(
      effectiveProviderKind(
        provider.kind as ProviderKind,
        provider.source,
        lookupBaseUrl
      ),
      lookupBaseUrl,
      parsed.modelId
    );

    const created = await prisma.aIModel.create({
      data: {
        providerId,
        modelId: parsed.modelId,
        displayName: parsed.displayName || null,
        contextLength:
          parsed.contextLength !== undefined
            ? parsed.contextLength
            : (caps?.contextLength ?? null),
        maxOutput:
          parsed.maxOutput !== undefined
            ? parsed.maxOutput
            : (caps?.maxOutput ?? null),
        reasoningStyle:
          parsed.reasoningStyle !== undefined
            ? parsed.reasoningStyle
            : (caps?.reasoningStyle ?? null),
        effortValues:
          parsed.effortValues !== undefined
            ? parsed.effortValues
            : (caps?.effortValues ?? []),
        supportsTools:
          parsed.supportsTools !== undefined
            ? parsed.supportsTools
            : (caps?.supportsTools ?? false),
        capabilitySource: hasManualOverrides ? "manual" : "catalog",
        defaultEffort: parsed.defaultEffort ?? "medium",
      },
    });

    return NextResponse.json(
      { data: { ...created, matchedCatalog: Boolean(caps) } },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    console.error("Enable AI model error:", error);
    return NextResponse.json(
      { error: "Failed to enable model" },
      { status: 500 }
    );
  }
}
