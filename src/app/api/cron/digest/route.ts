import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { buildAndSendDigest } from "@/lib/telegram/digest-builder";
import { verifyCronAuth } from "@/lib/cron-auth";
import { latestDueSlot, previousSlotAt, recordFailedAttempt, shouldAttempt } from "@/lib/schedule";
import { resolveTimezone } from "@/lib/timezone";
import { unwrapPlanError } from "@/lib/ai/chatgpt-plan/errors";
import { notifyPlanBriefingFailure } from "@/lib/ai/chatgpt-plan/briefing-notice";

const inProgressUsers = new Set<string>();

// When the web briefing is scheduled for (about) the same time, give it this
// long to produce the digest instead of running the AI pipeline twice.
const WAIT_FOR_WEB_BRIEFING_MS = 20 * 60_000;

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!verifyCronAuth(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const users = await prisma.telegramSettings.findMany({
      where: { isActive: true },
      include: {
        user: { include: { aiSettings: true } },
      },
    });

    const now = new Date();
    let sent = 0;
    let failed = 0;
    let skipped = 0;

    for (const ts of users) {
      if (!ts.scheduleTimes?.length) continue;
      if (inProgressUsers.has(ts.userId)) continue;

      const tz = resolveTimezone(ts.timezone);
      const due = latestDueSlot(ts.scheduleTimes, tz, now);
      // lastDigestSentDate holds the last delivered slot ("YYYY-MM-DD HH:MM"),
      // so every configured time fires once per day, late runs catch up once,
      // and the 60s cron ticks never double-send.
      if (!due || ts.lastDigestSentDate === due.key) continue;

      const attemptKey = `tg:${ts.userId}:${due.key}`;
      if (!shouldAttempt(attemptKey)) continue;

      const ai = ts.user.aiSettings;
      if (ai?.briefingEnabled && ai.briefingTimes?.length) {
        const webDue = latestDueSlot(ai.briefingTimes, resolveTimezone(ai.briefingTimezone), now);
        if (webDue && now.getTime() - webDue.at.getTime() < WAIT_FOR_WEB_BRIEFING_MS) {
          const ready = await prisma.digest.count({
            where: { userId: ts.userId, source: "scheduled", createdAt: { gte: webDue.at } },
          });
          if (ready === 0) continue; // web briefing still generating; next tick
        }
      }

      inProgressUsers.add(ts.userId);
      try {
        // Claim the slot before the (slow, multi-message) send so an
        // overlapping tick can't start a second delivery.
        await prisma.telegramSettings.update({
          where: { id: ts.id },
          data: { lastDigestSentDate: due.key },
        });

        const result = await buildAndSendDigest({
          userId: ts.userId,
          chatId: ts.chatId,
          language: ts.user.aiSettings?.language || "en",
          // A later slot must not resend the morning's digest: only reuse one
          // made since the previous slot, otherwise generate a fresh one.
          notBefore: previousSlotAt(ts.scheduleTimes, tz, due) ?? undefined,
          trigger: "scheduled",
        });

        if (result === "sent") {
          sent++;
        } else if (result === "plan-skipped") {
          skipped++;
          recordFailedAttempt(attemptKey, true);
        } else {
          failed++;
          recordFailedAttempt(attemptKey, result === "no-articles");
          // Release the claim so the spaced retry can deliver it.
          if (result !== "no-articles") {
            await prisma.telegramSettings.update({
              where: { id: ts.id },
              data: { lastDigestSentDate: ts.lastDigestSentDate },
            });
          }
        }
      } catch (err) {
        const planErr = unwrapPlanError(err);
        if (planErr) {
          skipped++;
          recordFailedAttempt(attemptKey, true);
          console.warn(
            `[Cron] Telegram digest for user ${ts.userId} skipped: ChatGPT plan (${planErr.reason})`
          );
          await notifyPlanBriefingFailure(ts.userId, planErr.reason);
        } else {
          failed++;
          recordFailedAttempt(attemptKey);
          console.error(`[Cron] Telegram digest failed for user ${ts.userId}:`, err);
        }
      } finally {
        inProgressUsers.delete(ts.userId);
      }
    }

    return NextResponse.json({
      data: { sent, failed, skipped, total: users.length },
    });
  } catch (error) {
    console.error("Cron digest error:", error);
    return NextResponse.json(
      { error: "Failed to run digest cron" },
      { status: 500 }
    );
  }
}
