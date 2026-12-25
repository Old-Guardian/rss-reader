import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { decryptSecret } from "@/lib/settings";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { resolveServerCredentials } from "@/lib/ai/legacy-migration";
import { CHATGPT_PLAN_KIND } from "@/lib/ai/chatgpt-plan/config";
import { planErrorResponse } from "@/lib/ai/chatgpt-plan/http";
import { listPlanModels, syncPlanModels } from "@/lib/ai/chatgpt-plan/service";
import { extractModelIds, validateBaseUrlOrError } from "../../helpers";

const DEFAULT_OPENAI_URL = "https://api.openai.com/v1";
const DEFAULT_ANTHROPIC_URL = "https://api.anthropic.com";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const rl = await checkRateLimit(`ai:models:${session.user.id}`, 20, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Try again later." },
      { status: 429, headers: rateLimitHeaders(rl, 20) }
    );
  }

  const { id } = await context.params;

  try {
    const provider = await prisma.aIProvider.findFirst({
      where: { id, userId: session.user.id },
    });
    if (!provider) {
      return NextResponse.json({ error: "Provider not found" }, { status: 404 });
    }

    if (provider.kind === CHATGPT_PLAN_KIND) {
      try {
        const details = await listPlanModels(session.user.id, provider.id);
        // Marks enabled models the plan no longer offers as unavailable.
        await syncPlanModels(provider.id, details);
        return NextResponse.json({
          data: {
            models: details.map((m) => m.slug),
            details,
          },
        });
      } catch (error) {
        const planResponse = planErrorResponse(error);
        if (planResponse) return planResponse;
        throw error;
      }
    }

    let apiKey: string | null = null;
    let baseUrl: string | null = provider.baseUrl;

    if (provider.source === "server") {
      if (provider.kind !== "openai" && provider.kind !== "anthropic") {
        return NextResponse.json({ error: "Unsupported server provider" }, { status: 400 });
      }
      const creds = await resolveServerCredentials(provider.kind);
      if (!creds.configured) {
        return NextResponse.json(
          { error: "Server default provider is not configured" },
          { status: 400 }
        );
      }
      apiKey = creds.apiKey;
      baseUrl = creds.baseUrl;
    } else {
      if (provider.apiKey) {
        try {
          apiKey = decryptSecret(provider.apiKey);
        } catch {
          return NextResponse.json(
            { error: "Failed to decrypt stored API key" },
            { status: 500 }
          );
        }
      }
      if (baseUrl) {
        const err = validateBaseUrlOrError(baseUrl);
        if (err) {
          return NextResponse.json({ error: err }, { status: 400 });
        }
      }
    }

    let modelsUrl: string;
    const headers: Record<string, string> = {};

    if (provider.kind === "anthropic") {
      const root = (baseUrl || DEFAULT_ANTHROPIC_URL).replace(/\/+$/, "").replace(/\/v1$/, "");
      modelsUrl = `${root}/v1/models`;
      if (apiKey) headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      const root = (baseUrl || DEFAULT_OPENAI_URL).replace(/\/+$/, "");
      modelsUrl = `${root}/models`;
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    }

    const res = await fetch(modelsUrl, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      return NextResponse.json(
        { error: `Provider returned HTTP ${res.status}` },
        { status: 502 }
      );
    }

    const data = await res.json();
    const models = extractModelIds(data);
    return NextResponse.json({ data: { models } });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Connection failed";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
