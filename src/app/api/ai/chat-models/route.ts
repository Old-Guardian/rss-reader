import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  getChatModelDefault,
  listProviders,
} from "@/lib/ai/registry";
import { effectiveProviderKind } from "@/lib/ai/provider-kind";

export async function GET(): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const userId = session.user.id;
    const providers = await listProviders(userId);
    const defaultModel = await getChatModelDefault(userId);

    return NextResponse.json({
      data: {
        providers: providers
          .filter((p) => p.source !== "server" || p.serverConfigured)
          .map((p) => ({
            id: p.id,
            name: p.name,
            models: p.models.map((m) => ({
              id: m.id,
              modelId: m.modelId,
              displayName: m.displayName,
              contextLength: m.contextLength,
              reasoningStyle: m.reasoningStyle,
              effortValues: m.effortValues,
              defaultEffort: m.defaultEffort,
              maxOutput: m.maxOutput,
              supportsTools: m.supportsTools,
              available: m.available,
              effectiveKind: effectiveProviderKind(p.kind, p.source, p.baseUrl),
            })),
          })),
        default: defaultModel,
      },
    });
  } catch (error) {
    console.error("List chat models error:", error);
    return NextResponse.json(
      { error: "Failed to load chat models" },
      { status: 500 }
    );
  }
}
