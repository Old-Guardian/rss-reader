import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { encryptSecret } from "@/lib/settings";
import {
  getTasksAndAgentsAffectedByProvider,
  listProviders,
} from "@/lib/ai/registry";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import {
  normalizeBaseUrlInput,
  providerKindSchema,
  serializeProvider,
  validateBaseUrlOrError,
} from "./helpers";

const createProviderSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(80),
  kind: providerKindSchema,
  baseUrl: z.string().trim().optional().nullable(),
  apiKey: z.string().trim().optional().nullable(),
});

export async function GET(): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const providers = await listProviders(session.user.id);
    await Promise.all(
      providers
        .filter((p) => p.kind === CHATGPT_PLAN_KIND && p.plan)
        .map(async (p) => {
          const affected = await getTasksAndAgentsAffectedByProvider(
            session.user.id,
            p.id
          );
          if (p.plan) {
            p.plan.affectedTasks = affected.tasks;
            p.plan.affectedAgents = affected.agents;
          }
        })
    );
    return NextResponse.json({ data: providers });
  } catch (error) {
    console.error("List AI providers error:", error);
    return NextResponse.json(
      { error: "Failed to load AI providers" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const parsed = createProviderSchema.parse(body);

    if (parsed.kind === CHATGPT_PLAN_KIND) {
      if (
        (parsed.baseUrl !== undefined && parsed.baseUrl !== null) ||
        (parsed.apiKey !== undefined && parsed.apiKey !== null)
      ) {
        return NextResponse.json(
          { error: "ChatGPT plan providers do not use a base URL or API key" },
          { status: 400 }
        );
      }
      const existingPlan = await prisma.aIProvider.findFirst({
        where: { userId: session.user.id, kind: CHATGPT_PLAN_KIND },
        select: { id: true },
      });
      if (existingPlan) {
        return NextResponse.json(
          { error: "You already have a ChatGPT plan provider" },
          { status: 409 }
        );
      }
      try {
        const created = await prisma.aIProvider.create({
          data: {
            userId: session.user.id,
            name: parsed.name,
            kind: CHATGPT_PLAN_KIND,
            source: "user",
            baseUrl: null,
            apiKey: null,
            planConnection: {
              create: { hostId: `urn:uuid:${crypto.randomUUID()}` },
            },
          },
          include: { models: true },
        });
        return NextResponse.json(
          { data: await serializeProvider(created) },
          { status: 201 }
        );
      } catch (err) {
        if (
          err &&
          typeof err === "object" &&
          "code" in err &&
          (err as { code?: unknown }).code === "P2002"
        ) {
          return NextResponse.json(
            { error: "You already have a ChatGPT plan provider" },
            { status: 409 }
          );
        }
        throw err;
      }
    }

    const baseUrl = normalizeBaseUrlInput(parsed.baseUrl);
    if (parsed.kind === "openai-compatible" && !baseUrl) {
      return NextResponse.json(
        { error: "Base URL is required for OpenAI-compatible providers" },
        { status: 400 }
      );
    }

    if (baseUrl) {
      const err = validateBaseUrlOrError(baseUrl);
      if (err) {
        return NextResponse.json({ error: err }, { status: 400 });
      }
    }

    const encryptedKey = parsed.apiKey ? encryptSecret(parsed.apiKey) : null;

    const created = await prisma.aIProvider.create({
      data: {
        userId: session.user.id,
        name: parsed.name,
        kind: parsed.kind,
        source: "user",
        baseUrl,
        apiKey: encryptedKey,
      },
      include: { models: true },
    });

    return NextResponse.json(
      { data: await serializeProvider(created) },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    console.error("Create AI provider error:", error);
    return NextResponse.json(
      { error: "Failed to create AI provider" },
      { status: 500 }
    );
  }
}
