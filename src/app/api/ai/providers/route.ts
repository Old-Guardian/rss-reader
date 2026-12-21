import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { encryptSecret } from "@/lib/settings";
import { listProviders } from "@/lib/ai/registry";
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
