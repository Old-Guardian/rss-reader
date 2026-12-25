import { prisma } from "@/lib/prisma";
import { sendPushToUser } from "@/lib/push";
import { sendMessage } from "@/lib/telegram/bot";
import { CHATGPT_PLAN_KIND } from "./config";
import { planErrorMessage, type PlanErrorReason } from "./errors";
import { ensurePlanConnectionRow } from "./store";

const NOTICE_ORDER: PlanErrorReason[] = [
  "multiple_users",
  "reauthorization_required",
  "usage_limit",
];

type NoticeReason = "multiple_users" | "reauthorization_required" | "usage_limit";

function isNoticeReason(reason: PlanErrorReason): reason is NoticeReason {
  return (NOTICE_ORDER as string[]).includes(reason);
}

async function claimNotice(
  userId: string,
  reason: NoticeReason
): Promise<boolean> {
  const provider = await prisma.aIProvider.findFirst({
    where: { userId, kind: CHATGPT_PLAN_KIND },
    select: { id: true },
  });
  if (!provider) return false;
  await ensurePlanConnectionRow(provider.id);

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${provider.id} FOR UPDATE`;
    const conn = await tx.chatGPTPlanConnection.findUnique({
      where: { providerId: provider.id },
      select: { briefingNoticeReasons: true },
    });
    if (!conn) return false;
    const stored = conn.briefingNoticeReasons;
    const already = stored.includes(reason);
    // Reaching a later gate proves the earlier ones recovered.
    const rank = NOTICE_ORDER.indexOf(reason);
    const kept = stored.filter((r) => {
      const idx = (NOTICE_ORDER as string[]).indexOf(r);
      return idx === -1 || idx >= rank;
    });
    const next = already ? kept : [...kept, reason];
    const ordered = [
      ...NOTICE_ORDER.filter((r) => next.includes(r)),
      ...next.filter((r) => !(NOTICE_ORDER as string[]).includes(r)),
    ];
    await tx.chatGPTPlanConnection.update({
      where: { providerId: provider.id },
      data: { briefingNoticeReasons: ordered },
    });
    return !already;
  });
}

async function releaseNotice(
  userId: string,
  reason: NoticeReason
): Promise<void> {
  const provider = await prisma.aIProvider.findFirst({
    where: { userId, kind: CHATGPT_PLAN_KIND },
    select: { id: true },
  });
  if (!provider) return;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${provider.id} FOR UPDATE`;
    const conn = await tx.chatGPTPlanConnection.findUnique({
      where: { providerId: provider.id },
      select: { briefingNoticeReasons: true },
    });
    if (!conn || !conn.briefingNoticeReasons.includes(reason)) return;
    await tx.chatGPTPlanConnection.update({
      where: { providerId: provider.id },
      data: {
        briefingNoticeReasons: conn.briefingNoticeReasons.filter(
          (r) => r !== reason
        ),
      },
    });
  });
}

export async function notifyPlanBriefingFailure(
  userId: string,
  reason: PlanErrorReason
): Promise<void> {
  if (!isNoticeReason(reason)) return;
  try {
    const claimed = await claimNotice(userId, reason);
    if (!claimed) return;

    const title = "Scheduled briefing not generated";
    const body = `${planErrorMessage(reason)} Feed2040 will try again at the next scheduled time.`;
    const url = reason === "usage_limit" ? "/briefing" : "/settings?tab=ai";
    let delivered = 0;

    try {
      const telegram = await prisma.telegramSettings.findUnique({
        where: { userId },
        select: { isActive: true, chatId: true },
      });
      if (telegram?.isActive) {
        try {
          const ok = await sendMessage(
            telegram.chatId,
            `${title}\n\n${body}`,
            undefined,
            userId
          );
          if (ok) delivered += 1;
        } catch (error) {
          console.error(
            "[ChatGPTPlan] Briefing failure Telegram notice failed:",
            error
          );
        }
      }
    } catch (error) {
      console.error(
        "[ChatGPTPlan] Could not read Telegram settings for briefing notice:",
        error
      );
    }

    try {
      delivered += await sendPushToUser(userId, { title, body, url });
    } catch (error) {
      console.error("[ChatGPTPlan] Briefing failure push notice failed:", error);
    }

    if (delivered === 0) {
      await releaseNotice(userId, reason);
    }
  } catch (error) {
    console.error("[ChatGPTPlan] Could not notify briefing failure:", error);
  }
}

export async function markPlanBriefingRecovered(
  userId: string,
  incompleteReason: string | null
): Promise<void> {
  try {
    const provider = await prisma.aIProvider.findFirst({
      where: { userId, kind: CHATGPT_PLAN_KIND },
      select: { id: true },
    });
    if (!provider) return;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ChatGPTPlanConnection" WHERE "providerId" = ${provider.id} FOR UPDATE`;
      const conn = await tx.chatGPTPlanConnection.findUnique({
        where: { providerId: provider.id },
        select: { briefingNoticeReasons: true },
      });
      if (!conn) return;
      const stored = conn.briefingNoticeReasons;
      const next = incompleteReason
        ? stored.filter(
            (r) =>
              r !== "multiple_users" && r !== "reauthorization_required"
          )
        : [];
      if (
        next.length === stored.length &&
        next.every((r, i) => r === stored[i])
      ) {
        return;
      }
      await tx.chatGPTPlanConnection.update({
        where: { providerId: provider.id },
        data: { briefingNoticeReasons: next },
      });
    });
  } catch (error) {
    console.error(
      "[ChatGPTPlan] Could not mark briefing notices recovered:",
      error
    );
  }
}

export async function recoverMultipleUsersNotice(): Promise<void> {
  try {
    const rows = await prisma.chatGPTPlanConnection.findMany({
      where: { briefingNoticeReasons: { has: "multiple_users" } },
      select: { providerId: true },
    });
    if (rows.length === 0) return;
    const userCount = await prisma.user.count();
    if (userCount !== 1) return;
    await prisma.$executeRaw`UPDATE "ChatGPTPlanConnection" SET "briefingNoticeReasons" = array_remove("briefingNoticeReasons", 'multiple_users') WHERE 'multiple_users' = ANY("briefingNoticeReasons")`;
  } catch (error) {
    console.error(
      "[ChatGPTPlan] Could not recover multiple_users notices:",
      error
    );
  }
}
