import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { encryptSecret } from "@/lib/settings";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { disconnectPlan } from "@/lib/ai/chatgpt-plan/service";
import {
  normalizeBaseUrlInput,
  serializeProvider,
  validateBaseUrlOrError,
} from "../helpers";

const updateProviderSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(80).optional(),
  baseUrl: z.string().trim().optional().nullable(),
  // undefined = keep unchanged; null or "" = clear; non-empty string = replace
  apiKey: z.string().trim().optional().nullable(),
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
    const existing = await prisma.aIProvider.findFirst({
      where: { id, userId: session.user.id },
    });
    if (!existing) {
      return NextResponse.json({ error: "Provider not found" }, { status: 404 });
    }

    const body = await req.json();
    const parsed = updateProviderSchema.parse(body);

    if (
      existing.source === "server" &&
      (parsed.baseUrl !== undefined || parsed.apiKey !== undefined)
    ) {
      return NextResponse.json(
        { error: "Server default provider credentials cannot be modified" },
        { status: 403 }
      );
    }

    if (
      existing.kind === CHATGPT_PLAN_KIND &&
      (parsed.baseUrl !== undefined || parsed.apiKey !== undefined)
    ) {
      return NextResponse.json(
        { error: "ChatGPT plan providers do not use a base URL or API key" },
        { status: 400 }
      );
    }

    let nextBaseUrl = existing.baseUrl;
    if (parsed.baseUrl !== undefined) {
      nextBaseUrl = normalizeBaseUrlInput(parsed.baseUrl);
      if (existing.kind === "openai-compatible" && !nextBaseUrl) {
        return NextResponse.json(
          { error: "Base URL is required for OpenAI-compatible providers" },
          { status: 400 }
        );
      }
      if (nextBaseUrl) {
        const err = validateBaseUrlOrError(nextBaseUrl);
        if (err) {
          return NextResponse.json({ error: err }, { status: 400 });
        }
      }
    }

    const updated = await prisma.aIProvider.update({
      where: { id: existing.id },
      data: {
        ...(parsed.name !== undefined && { name: parsed.name }),
        ...(parsed.baseUrl !== undefined && { baseUrl: nextBaseUrl }),
        ...(parsed.apiKey !== undefined && {
          apiKey: parsed.apiKey ? encryptSecret(parsed.apiKey) : null,
        }),
      },
      include: {
        models: { orderBy: [{ displayName: "asc" }, { modelId: "asc" }] },
      },
    });

    return NextResponse.json({ data: await serializeProvider(updated) });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    console.error("Update AI provider error:", error);
    return NextResponse.json(
      { error: "Failed to update AI provider" },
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
    const existing = await prisma.aIProvider.findFirst({
      where: { id, userId: session.user.id },
      select: { id: true, source: true, kind: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "Provider not found" }, { status: 404 });
    }
    if (existing.source === "server") {
      return NextResponse.json(
        { error: "Server default providers cannot be deleted" },
        { status: 403 }
      );
    }

    if (existing.kind === CHATGPT_PLAN_KIND) {
      let revoked = false;
      let message =
        "Removed the ChatGPT plan provider, but the authorization could not be revoked. Remove Feed2040 in ChatGPT settings if it still has access.";
      try {
        const disconnect = await disconnectPlan(session.user.id, existing.id);
        revoked = disconnect.confirmed;
        message = disconnect.message;
      } catch (err) {
        console.error("Revoke ChatGPT plan before delete failed:", err);
      }
      await prisma.aIProvider.delete({ where: { id: existing.id } });
      return NextResponse.json({
        data: { deleted: true, revoked, message },
      });
    }

    await prisma.aIProvider.delete({ where: { id: existing.id } });
    return NextResponse.json({ data: { deleted: true } });
  } catch (error) {
    console.error("Delete AI provider error:", error);
    return NextResponse.json(
      { error: "Failed to delete AI provider" },
      { status: 500 }
    );
  }
}
