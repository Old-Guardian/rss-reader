import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { z } from "zod";
import { CUSTOM_INSTRUCTIONS_MAX } from "@/lib/ai/agents-shared";
import { isTaskUsingPlanModel } from "@/lib/ai/registry";

const aiSettingsSchema = z.object({
  autoSummarize: z.boolean().optional(),
  language: z.string().min(2).optional(),
  customInstructions: z
    .string()
    .max(
      CUSTOM_INSTRUCTIONS_MAX,
      `Custom instructions must be at most ${CUSTOM_INSTRUCTIONS_MAX} characters`
    )
    .optional(),
  briefingEnabled: z.boolean().optional(),
  briefingTimes: z.array(z.string()).optional(),
  briefingTimezone: z.string().optional(),
  briefingHours: z.number().min(1).max(168).optional(),
  briefingCategories: z.array(z.string()).optional(),
});

export async function GET(): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const userId = session.user.id;
    const aiSettings = await prisma.aISettings.findUnique({
      where: { userId },
    });
    let scheduledBriefingPlanBlocked = false;
    try {
      scheduledBriefingPlanBlocked =
        (await isTaskUsingPlanModel(userId, "summary")) ||
        (await isTaskUsingPlanModel(userId, "briefing"));
    } catch {
      /* leave false if task settings cannot be read */
    }

    const defaults = {
      autoSummarize: false,
      language: "en",
      customInstructions: "",
      briefingEnabled: false,
      briefingTimes: [],
      briefingTimezone: "Europe/Istanbul",
      briefingHours: 24,
      briefingCategories: [],
      scheduledBriefingPlanBlocked,
    };

    if (!aiSettings) {
      return NextResponse.json({ data: defaults });
    }

    return NextResponse.json({
      data: {
        autoSummarize: aiSettings.autoSummarize,
        language: aiSettings.language || defaults.language,
        customInstructions: aiSettings.customInstructions ?? "",
        briefingEnabled: aiSettings.briefingEnabled,
        briefingTimes: aiSettings.briefingTimes,
        briefingTimezone: aiSettings.briefingTimezone,
        briefingHours: aiSettings.briefingHours,
        briefingCategories: aiSettings.briefingCategories,
        scheduledBriefingPlanBlocked,
      },
    });
  } catch (error) {
    console.error("Get AI settings error:", error);
    return NextResponse.json(
      { error: "Failed to fetch AI settings" },
      { status: 500 }
    );
  }
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const data = aiSettingsSchema.parse(body);

    await prisma.aISettings.upsert({
      where: { userId: session.user.id },
      create: {
        userId: session.user.id,
        autoSummarize: data.autoSummarize ?? false,
        language: data.language ?? "en",
        customInstructions: data.customInstructions ?? "",
        briefingEnabled: data.briefingEnabled ?? false,
        briefingTimes: data.briefingTimes ?? [],
        briefingTimezone: data.briefingTimezone ?? "Europe/Istanbul",
        briefingHours: data.briefingHours ?? 24,
        briefingCategories: data.briefingCategories ?? [],
      },
      update: {
        ...(data.autoSummarize !== undefined && { autoSummarize: data.autoSummarize }),
        ...(data.language !== undefined && { language: data.language }),
        ...(data.customInstructions !== undefined && { customInstructions: data.customInstructions }),
        ...(data.briefingEnabled !== undefined && { briefingEnabled: data.briefingEnabled }),
        ...(data.briefingTimes !== undefined && { briefingTimes: data.briefingTimes }),
        ...(data.briefingTimezone !== undefined && { briefingTimezone: data.briefingTimezone }),
        ...(data.briefingHours !== undefined && { briefingHours: data.briefingHours }),
        ...(data.briefingCategories !== undefined && { briefingCategories: data.briefingCategories }),
      },
    });

    return NextResponse.json({ data: { success: true } });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      );
    }
    console.error("Update AI settings error:", error);
    return NextResponse.json(
      { error: "Failed to update AI settings" },
      { status: 500 }
    );
  }
}
