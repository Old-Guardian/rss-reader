import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { lookupCapabilities, type ProviderKind } from "@/lib/ai/catalog";
import { resolveServerCredentials } from "@/lib/ai/legacy-migration";
import { effectiveProviderKind } from "@/lib/ai/provider-kind";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { effortSchema, reasoningStyleSchema } from "../../providers/helpers";

const updateModelSchema = z.object({
  displayName: z.string().trim().max(120).optional().nullable(),
  contextLength: z.number().int().positive().max(10_000_000).optional().nullable(),
  maxOutput: z.number().int().positive().max(10_000_000).optional().nullable(),
  reasoningStyle: reasoningStyleSchema.optional(),
  effortValues: z.array(z.string()).optional(),
  supportsTools: z.boolean().optional(),
  defaultEffort: effortSchema.optional(),
  resetFromCatalog: z.boolean().optional(),
});

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;

  try {
    const existing = await prisma.aIModel.findFirst({
      where: { id, provider: { userId: session.user.id } },
      include: { provider: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "Model not found" }, { status: 404 });
    }

    const body = await req.json();
    const parsed = updateModelSchema.parse(body);

    if (existing.provider.kind === CHATGPT_PLAN_KIND) {
      if (
        parsed.resetFromCatalog ||
        parsed.contextLength !== undefined ||
        parsed.maxOutput !== undefined ||
        parsed.reasoningStyle !== undefined ||
        parsed.effortValues !== undefined ||
        parsed.supportsTools !== undefined
      ) {
        return NextResponse.json(
          {
            error:
              "ChatGPT plan model capabilities are set by the plan and catalog.",
          },
          { status: 400 }
        );
      }
      const updated = await prisma.aIModel.update({
        where: { id: existing.id },
        data: {
          ...(parsed.displayName !== undefined && {
            displayName: parsed.displayName || null,
          }),
          ...(parsed.defaultEffort !== undefined && {
            defaultEffort: parsed.defaultEffort,
          }),
        },
      });
      return NextResponse.json({ data: updated });
    }

    if (parsed.resetFromCatalog) {
      let lookupBaseUrl = existing.provider.baseUrl;
      if (existing.provider.source === "server" && existing.provider.kind === "openai") {
        const creds = await resolveServerCredentials("openai");
        lookupBaseUrl = creds.baseUrl;
      }

      const caps = await lookupCapabilities(
        effectiveProviderKind(
          existing.provider.kind as ProviderKind,
          existing.provider.source,
          lookupBaseUrl
        ),
        lookupBaseUrl,
        existing.modelId
      );
      if (!caps) {
        return NextResponse.json(
          { error: "This model was not found in the capability catalog" },
          { status: 404 }
        );
      }

      const updated = await prisma.aIModel.update({
        where: { id: existing.id },
        data: {
          contextLength: caps.contextLength,
          maxOutput: caps.maxOutput,
          reasoningStyle: caps.reasoningStyle,
          effortValues: caps.effortValues,
          supportsTools: caps.supportsTools,
          capabilitySource: "catalog",
        },
      });
      return NextResponse.json({ data: updated });
    }

    const touchesCapabilities =
      parsed.contextLength !== undefined ||
      parsed.maxOutput !== undefined ||
      parsed.reasoningStyle !== undefined ||
      parsed.effortValues !== undefined ||
      parsed.supportsTools !== undefined;

    const updated = await prisma.aIModel.update({
      where: { id: existing.id },
      data: {
        ...(parsed.displayName !== undefined && {
          displayName: parsed.displayName || null,
        }),
        ...(parsed.contextLength !== undefined && {
          contextLength: parsed.contextLength,
        }),
        ...(parsed.maxOutput !== undefined && {
          maxOutput: parsed.maxOutput,
        }),
        ...(parsed.reasoningStyle !== undefined && {
          reasoningStyle: parsed.reasoningStyle,
        }),
        ...(parsed.effortValues !== undefined && {
          effortValues: parsed.effortValues,
        }),
        ...(parsed.supportsTools !== undefined && {
          supportsTools: parsed.supportsTools,
        }),
        ...(parsed.defaultEffort !== undefined && {
          defaultEffort: parsed.defaultEffort,
        }),
        ...(touchesCapabilities && { capabilitySource: "manual" }),
      },
    });

    return NextResponse.json({ data: updated });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    console.error("Update AI model error:", error);
    return NextResponse.json(
      { error: "Failed to update model" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;

  try {
    const existing = await prisma.aIModel.findFirst({
      where: { id, provider: { userId: session.user.id } },
      select: { id: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "Model not found" }, { status: 404 });
    }

    await prisma.aIModel.delete({ where: { id: existing.id } });
    return NextResponse.json({ data: { deleted: true } });
  } catch (error) {
    console.error("Delete AI model error:", error);
    return NextResponse.json(
      { error: "Failed to delete model" },
      { status: 500 }
    );
  }
}
