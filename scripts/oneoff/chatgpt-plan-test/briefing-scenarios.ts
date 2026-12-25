import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { Telegram } from "telegraf";
import webpush from "web-push";
import { prisma } from "@/lib/prisma";
import { decryptSecret, setUserApiKey } from "@/lib/settings";
import { dateKeyInTz, minutesOfDayInTz } from "@/lib/timezone";
import { USAGE_LIMIT_CODE } from "@/lib/ai/chatgpt-plan";
import { unwrapPlanError } from "@/lib/ai/chatgpt-plan/errors";
import {
  completePlanSignIn,
  disconnectPlan,
  getPlanConnectionStatus,
  setPlanScheduledUse,
  startPlanSignIn,
} from "@/lib/ai/chatgpt-plan/service";
import { ensurePlanAccessToken } from "@/lib/ai/chatgpt-plan/store";
import {
  notifyPlanBriefingFailure,
} from "@/lib/ai/chatgpt-plan/briefing-notice";
import {
  generateAndStoreDigest,
  isScheduledBriefingPlanBlocked,
} from "@/lib/ai/digest-service";
import { generateCategorizedDigest } from "@/lib/ai/summarizer";
import { POST as webDigestCron } from "@/app/api/cron/web-digest/route";
import { POST as telegramDigestCron } from "@/app/api/cron/digest/route";
import { GET as internalDigestGet } from "@/app/api/internal/digest/route";
import { buildStreamEvents, type MockServer } from "./mock-server";
import type { Checks } from "./checks";

type NoticeSnapshot = { telegram: number; push: number };

type PushPayload = { title?: string; body?: string; url?: string };

interface Recorders {
  telegramMessages: Array<{ chatId: string; text: string }>;
  pushPayloads: Array<{ endpoint: string; payload: PushPayload }>;
  flags: { failTelegram: boolean; failPush: boolean };
  restore: () => void;
}

const NOTICE_TITLE = "Scheduled briefing not generated";
const INCOMPLETE_SENTENCE =
  "Incomplete: the ChatGPT plan usage limit was reached before this briefing was finished.";

function installRecorders(): Recorders {
  const telegramMessages: Array<{ chatId: string; text: string }> = [];
  const pushPayloads: Array<{ endpoint: string; payload: PushPayload }> = [];
  const flags = { failTelegram: false, failPush: false };

  const telegramProto = Telegram.prototype as unknown as {
    sendMessage: (...args: unknown[]) => Promise<unknown>;
  };
  const originalTelegramSend = telegramProto.sendMessage;
  telegramProto.sendMessage = async (...args: unknown[]) => {
    const chatId = String(args[0] ?? "");
    const text = String(args[1] ?? "");
    if (flags.failTelegram) throw new Error("mock telegram failure");
    telegramMessages.push({ chatId, text });
    return { message_id: telegramMessages.length };
  };

  const webpushTarget = webpush as unknown as {
    sendNotification: (subscription: unknown, payload: string) => Promise<unknown>;
  };
  const originalPushSend = webpushTarget.sendNotification;
  webpushTarget.sendNotification = async (subscription, payload) => {
    if (flags.failPush) {
      const err = new Error("mock push failure") as Error & { statusCode?: number };
      err.statusCode = 500;
      throw err;
    }
    let endpoint = "";
    if (subscription && typeof subscription === "object" && "endpoint" in subscription) {
      const value = (subscription as { endpoint?: unknown }).endpoint;
      if (typeof value === "string") endpoint = value;
    }
    let parsed: PushPayload = {};
    try {
      const raw = JSON.parse(payload) as unknown;
      if (raw && typeof raw === "object") parsed = raw as PushPayload;
    } catch {
      /* keep empty payload for the assertion */
    }
    pushPayloads.push({ endpoint, payload: parsed });
    return { statusCode: 201 };
  };

  return {
    telegramMessages,
    pushPayloads,
    flags,
    restore: () => {
      telegramProto.sendMessage = originalTelegramSend;
      webpushTarget.sendNotification = originalPushSend;
    },
  };
}

function telegramNoticeCount(rec: Recorders): number {
  return rec.telegramMessages.filter((m) => m.text.includes(NOTICE_TITLE)).length;
}

function noticeSnapshot(rec: Recorders): NoticeSnapshot {
  return {
    telegram: telegramNoticeCount(rec),
    push: rec.pushPayloads.length,
  };
}

function sameSnapshot(a: NoticeSnapshot, b: NoticeSnapshot): boolean {
  return a.telegram === b.telegram && a.push === b.push;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function pickTestTimezone(now: Date): { tz: string; minute: number } {
  const zones = [
    "Pacific/Honolulu",
    "America/Anchorage",
    "America/Los_Angeles",
    "America/Denver",
    "America/Chicago",
    "America/New_York",
    "America/Halifax",
    "America/Sao_Paulo",
    "Atlantic/Azores",
    "Europe/London",
    "Europe/Paris",
    "Europe/Istanbul",
    "Asia/Dubai",
    "Asia/Karachi",
    "Asia/Dhaka",
    "Asia/Bangkok",
    "Asia/Shanghai",
    "Asia/Tokyo",
    "Australia/Sydney",
    "Pacific/Auckland",
    "Pacific/Kiritimati",
  ];
  let best: { tz: string; minute: number; dist: number } | null = null;
  for (const tz of zones) {
    const minute = minutesOfDayInTz(tz, now);
    const dist = Math.abs(minute - 13 * 60);
    if (!best || dist < best.dist) best = { tz, minute, dist };
  }
  return { tz: best!.tz, minute: best!.minute };
}

function decryptMaybe(value: string | null): string | null {
  if (!value) return null;
  try {
    return decryptSecret(value);
  } catch {
    return null;
  }
}

async function createOtherProviderServer(): Promise<{
  baseUrl: string;
  requests: () => number;
  reset: () => void;
  close: () => Promise<void>;
}> {
  let count = 0;
  const server = http.createServer(async (req, res) => {
    count += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    let promptText = "";
    let model = "other-model";
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: unknown;
        messages?: Array<{ content?: unknown }>;
      };
      if (typeof body.model === "string") model = body.model;
      if (Array.isArray(body.messages)) {
        promptText = body.messages
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
          .join("\n");
      }
    } catch {
      /* fall through with defaults */
    }
    let content = JSON.stringify({ scores: {} });
    if (promptText.includes("Create briefing") || promptText.includes("pre-scored")) {
      content = JSON.stringify({
        items: [
          {
            headline: "Other provider item",
            summary: "Written by the non-plan provider.",
            impact: "medium",
            url: "https://example.test/other-provider",
            tags: ["other"],
          },
        ],
      });
    } else if (promptText.includes("Rate these articles") || promptText.includes("news analyst")) {
      content = JSON.stringify({ scores: {} });
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `chatcmpl_${crypto.randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      })
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests: () => count,
    reset: () => {
      count = 0;
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    },
  };
}

export interface BriefingScenarioContext {
  checks: Checks;
  mock: MockServer;
  userId: string;
  providerId: string;
  planModelRowId: string;
  planModelId: string;
  otherProviderId: string;
  otherModelRowId: string;
  spawnChild: (
    args: string[]
  ) => Promise<{ ok: boolean; result?: Record<string, unknown>; output: string }>;
}

export async function runBriefingScenarios(
  ctx: BriefingScenarioContext
): Promise<void> {
  const { checks, mock, userId, providerId } = ctx;
  const rec = installRecorders();
  const other = await createOtherProviderServer();
  const nowAtStart = new Date();
  const zone = pickTestTimezone(nowAtStart);
  const tz = zone.tz;
  let slotMinute = zone.minute - 1;
  const usedSlots = new Set<string>();

  if (slotMinute < 120) {
    throw new Error(`Chosen test timezone ${tz} leaves too few slot minutes`);
  }

  function nextSlot(): { slot: string; key: string } {
    while (slotMinute >= 0) {
      const minute = slotMinute--;
      const slot = `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
      if (usedSlots.has(slot)) continue;
      usedSlots.add(slot);
      return {
        slot,
        key: `${dateKeyInTz(tz, new Date())} ${slot}`,
      };
    }
    throw new Error("Ran out of test slots");
  }

  async function readPlanRow() {
    return prisma.chatGPTPlanConnection.findUniqueOrThrow({
      where: { providerId },
    });
  }

  async function expectError(fn: () => Promise<unknown>): Promise<unknown> {
    try {
      await fn();
      return null;
    } catch (err) {
      return err;
    }
  }

  async function connectSameAccount(): Promise<void> {
    const started = await startPlanSignIn(userId, providerId);
    const reg = mock.registerAuthorization(started.url);
    await completePlanSignIn(userId, providerId, reg.makeCallbackUrl());
  }

  async function setTasks(tasks: {
    summaryPlan: boolean;
    briefingPlan: boolean;
  }): Promise<void> {
    const summaryModelId = tasks.summaryPlan
      ? ctx.planModelRowId
      : ctx.otherModelRowId;
    const briefingModelId = tasks.briefingPlan
      ? ctx.planModelRowId
      : ctx.otherModelRowId;
    await prisma.aITaskSetting.upsert({
      where: { userId_task: { userId, task: "summary" } },
      create: { userId, task: "summary", modelId: summaryModelId },
      update: { modelId: summaryModelId },
    });
    await prisma.aITaskSetting.upsert({
      where: { userId_task: { userId, task: "briefing" } },
      create: { userId, task: "briefing", modelId: briefingModelId },
      update: { modelId: briefingModelId },
    });
  }

  async function setArticles(count: number): Promise<void> {
    const feeds = await prisma.feed.findMany({
      where: { userId },
      select: { id: true },
    });
    if (feeds.length > 0) {
      await prisma.article.deleteMany({
        where: { feedId: { in: feeds.map((f) => f.id) } },
      });
    }
    if (count === 0) return;
    let feed = feeds[0];
    if (!feed) {
      feed = await prisma.feed.create({
        data: {
          userId,
          title: "Plan Test Feed",
          url: `https://example.test/feed-${crypto.randomUUID()}`,
          isSystem: false,
        },
        select: { id: true },
      });
    }
    const run = crypto.randomUUID().slice(0, 8);
    const base = Date.now();
    await prisma.article.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        feedId: feed!.id,
        title: `Briefing topic ${run} item${i} alpha${i * 3}`,
        url: `https://example.test/briefing/${run}/${i + 1}`,
        guid: `briefing-${run}-${i + 1}`,
        summary: `Brief ${run} gamma${i * 5} delta${i * 7}`,
        publishedAt: new Date(base - 60_000 - i * 1000),
      })),
    });
  }

  async function deleteDigests(): Promise<void> {
    await prisma.digest.deleteMany({ where: { userId } });
  }

  async function resetNotices(): Promise<void> {
    await prisma.chatGPTPlanConnection.update({
      where: { providerId },
      data: { briefingNoticeReasons: [] },
    });
  }

  async function setConsent(allowed: boolean): Promise<boolean> {
    return setPlanScheduledUse(userId, providerId, allowed);
  }

  async function configureWeb(
    slot: string | null,
    enabled: boolean,
    resetFailedSlot = true
  ): Promise<void> {
    const data = {
      language: "en",
      briefingTimezone: tz,
      briefingEnabled: enabled,
      briefingTimes: slot ? [slot] : [],
      briefingHours: 24,
      briefingCategories: [] as string[],
      ...(resetFailedSlot ? { lastPlanFailedSlot: null } : {}),
    };
    await prisma.aISettings.upsert({
      where: { userId },
      create: { userId, ...data },
      update: data,
    });
  }

  async function configureTelegram(opts: {
    slot?: string | null;
    active: boolean;
    lastDigestSentDate?: string | null;
  }): Promise<void> {
    const data = {
      isActive: opts.active,
      scheduleTimes: opts.slot ? [opts.slot] : [],
      timezone: tz,
      lastDigestSentDate: opts.lastDigestSentDate ?? null,
    };
    await prisma.telegramSettings.upsert({
      where: { userId },
      create: {
        userId,
        telegramUserId: `tg-${userId}`,
        chatId: "1001",
        summaryCategories: [],
        ...data,
      },
      update: data,
    });
  }

  const PUSH_ENDPOINT = "https://push.example.test/briefing-test";
  async function setPushEnabled(enabled: boolean): Promise<void> {
    if (!enabled) {
      await prisma.pushSubscription.deleteMany({ where: { userId } });
      return;
    }
    await prisma.pushSubscription.upsert({
      where: { endpoint: PUSH_ENDPOINT },
      create: {
        userId,
        endpoint: PUSH_ENDPOINT,
        p256dh: "mock-p256dh",
        auth: "mock-auth",
      },
      update: {
        userId,
        p256dh: "mock-p256dh",
        auth: "mock-auth",
      },
    });
  }

  function queueText(text: string): void {
    mock.queueSse(
      buildStreamEvents({ model: ctx.planModelId, text }).events
    );
  }

  function queueScoring(): void {
    queueText(JSON.stringify({ scores: {} }));
  }

  function queueWriting(label = "Test item"): void {
    queueText(
      JSON.stringify({
        items: [
          {
            headline: `${label} headline`,
            summary: `${label} summary`,
            impact: "medium",
            url: "https://example.test/item",
            tags: ["test"],
          },
        ],
      })
    );
  }

  function queueUsageLimit(): void {
    mock.queueHttpError(429, {
      error: {
        code: USAGE_LIMIT_CODE,
        type: "usage_limit",
        message: "usage limit reached",
      },
    });
  }

  function queueCompleteDigestResponses(articleCount: number): number {
    const scoringBatches = Math.ceil(articleCount / 50);
    const writingBatches = Math.ceil(Math.min(articleCount, 80) / 40);
    for (let i = 0; i < scoringBatches; i++) queueScoring();
    for (let i = 0; i < writingBatches; i++) queueWriting(`batch ${i + 1}`);
    return scoringBatches + writingBatches;
  }

  async function callWebCron(): Promise<{
    status: number;
    body: {
      data?: { generated?: number; skipped?: number; total?: number };
      error?: string;
    };
  }> {
    const req = new NextRequest("http://localhost/api/cron/web-digest", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    const res = await webDigestCron(req);
    return { status: res.status, body: await res.json() };
  }

  async function callTelegramCron(): Promise<{
    status: number;
    body: {
      data?: { sent?: number; failed?: number; skipped?: number; total?: number };
      error?: string;
    };
  }> {
    const req = new NextRequest("http://localhost/api/cron/digest", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    const res = await telegramDigestCron(req);
    return { status: res.status, body: await res.json() };
  }

  async function runCompleteManualBriefing(count = 3): Promise<void> {
    await setArticles(count);
    await deleteDigests();
    queueCompleteDigestResponses(count);
    const result = await generateAndStoreDigest({
      userId,
      hours: 24,
      source: "web",
      trigger: "manual",
      language: "en",
    });
    if (!result.ok) {
      throw new Error(`complete manual briefing failed: ${result.reason}`);
    }
    await deleteDigests();
  }

  async function assertScheduledRoutesSkip(
    label: string,
    tasks: { summaryPlan: boolean; briefingPlan: boolean }
  ): Promise<void> {
    await setTasks(tasks);
    await setConsent(false);
    await setArticles(3);
    await deleteDigests();
    await configureTelegram({ slot: null, active: false });
    const webSlot = nextSlot();
    await configureWeb(webSlot.slot, true);
    const requestBefore = mock.state.responseCount;
    const noticesBefore = noticeSnapshot(rec);
    const web = await callWebCron();

    await deleteDigests();
    const tgSlot = nextSlot();
    await configureWeb(null, false, false);
    await configureTelegram({
      slot: tgSlot.slot,
      active: true,
      lastDigestSentDate: null,
    });
    const tg = await callTelegramCron();

    checks.check(
      web.status === 200 &&
        (web.body.data?.generated ?? 0) === 0 &&
        tg.status === 200 &&
        (tg.body.data?.sent ?? 0) === 0 &&
        mock.state.responseCount === requestBefore &&
        sameSnapshot(noticeSnapshot(rec), noticesBefore) &&
        (await prisma.digest.count({ where: { userId } })) === 0,
      label,
      `web=${JSON.stringify(web.body)} tg=${JSON.stringify(tg.body)}`
    );
  }

  try {
    await prisma.aIProvider.update({
      where: { id: ctx.otherProviderId },
      data: { baseUrl: other.baseUrl },
    });
    await setUserApiKey(userId, "telegramBotToken", "123456:mock-token");
    await configureTelegram({ slot: null, active: false });

    // ── A. consent switch ────────────────────────────────────────────
    {
      const row = await readPlanRow();
      const status = await getPlanConnectionStatus(userId, providerId);
      checks.check(
        row.scheduledUseAllowedAt === null &&
          row.briefingNoticeReasons.length === 0 &&
          status.scheduledUseAllowed === false &&
          (await isScheduledBriefingPlanBlocked(userId)) === true,
        "switch: default off and scheduled briefing blocked"
      );
    }

    {
      const nonPlanErr = await expectError(() =>
        setPlanScheduledUse(userId, ctx.otherProviderId, true)
      );
      const otherUserId = (
        await prisma.user.create({
          data: {
            username: `plan_test_switch_${crypto.randomUUID().slice(0, 8)}`,
            name: "Switch other",
            password: "not-a-real-password",
            role: "user",
          },
          select: { id: true },
        })
      ).id;
      const otherProviderId = (
        await prisma.aIProvider.create({
          data: {
            userId: otherUserId,
            name: "ChatGPT plan",
            kind: "chatgpt-plan",
            source: "user",
            planConnection: {
              create: { hostId: `urn:uuid:${crypto.randomUUID()}` },
            },
          },
          select: { id: true },
        })
      ).id;
      const crossUserErr = await expectError(() =>
        setPlanScheduledUse(userId, otherProviderId, true)
      );
      await prisma.user.delete({ where: { id: otherUserId } });
      checks.check(
        nonPlanErr instanceof Error &&
          /not found/i.test(nonPlanErr.message) &&
          crossUserErr instanceof Error &&
          /not found/i.test(crossUserErr.message),
        "switch: non-plan and another user's provider are refused"
      );
    }

    {
      const on = await setPlanScheduledUse(userId, providerId, true);
      const row1 = await readPlanRow();
      const status = await getPlanConnectionStatus(userId, providerId);
      checks.check(
        on === true &&
          row1.scheduledUseAllowedAt !== null &&
          status.scheduledUseAllowed === true,
        "switch: turning on while connected sets consent"
      );
      const firstTs = row1.scheduledUseAllowedAt!.getTime();
      await new Promise((resolve) => setTimeout(resolve, 15));
      const onAgain = await setPlanScheduledUse(userId, providerId, true);
      const row2 = await readPlanRow();
      checks.check(
        onAgain === true && row2.scheduledUseAllowedAt?.getTime() === firstTs,
        "switch: turning on again keeps the original timestamp"
      );
      const off = await setPlanScheduledUse(userId, providerId, false);
      const rowOff = await readPlanRow();
      checks.check(
        off === false &&
          rowOff.scheduledUseAllowedAt === null &&
          (await getPlanConnectionStatus(userId, providerId))
            .scheduledUseAllowed === false,
        "switch: turning off clears consent"
      );

      await setPlanScheduledUse(userId, providerId, true);
      await prisma.chatGPTPlanConnection.update({
        where: { providerId },
        data: { briefingNoticeReasons: ["usage_limit"] },
      });
      const disconnected = await disconnectPlan(userId, providerId);
      const rowDisc = await readPlanRow();
      checks.check(
        disconnected.confirmed === true &&
          rowDisc.status === "disconnected" &&
          rowDisc.scheduledUseAllowedAt === null &&
          rowDisc.briefingNoticeReasons.length === 0,
        "switch: disconnect clears consent and notice reasons"
      );
      const offWhileDisc = await setPlanScheduledUse(userId, providerId, false);
      checks.check(
        offWhileDisc === false,
        "switch: turning off while disconnected is allowed"
      );
      const onDiscErr = await expectError(() =>
        setPlanScheduledUse(userId, providerId, true)
      );
      checks.check(
        unwrapPlanError(onDiscErr)?.reason === "reauthorization_required",
        "switch: turning on while disconnected is refused"
      );

      await connectSameAccount();
      const rowReconnect = await readPlanRow();
      checks.check(
        rowReconnect.status === "connected" &&
          rowReconnect.scheduledUseAllowedAt === null &&
          (await getPlanConnectionStatus(userId, providerId))
            .scheduledUseAllowed === false,
        "switch: reconnecting keeps the switch off"
      );
    }

    {
      await setPlanScheduledUse(userId, providerId, true);
      await prisma.chatGPTPlanConnection.update({
        where: { providerId },
        data: {
          briefingNoticeReasons: [
            "multiple_users",
            "reauthorization_required",
            "usage_limit",
          ],
        },
      });
      await prisma.chatGPTPlanConnection.update({
        where: { providerId },
        data: { accessTokenExpiresAt: new Date(0) },
      });
      const before = await readPlanRow();
      const refreshPlain = decryptMaybe(before.refreshToken);
      mock.revokeRefreshToken(refreshPlain!);
      const refreshErr = await expectError(() =>
        ensurePlanAccessToken({ userId, providerId })
      );
      const afterNeeds = await readPlanRow();
      checks.check(
        unwrapPlanError(refreshErr)?.reason === "reauthorization_required" &&
          afterNeeds.status === "needs_reconnect" &&
          afterNeeds.scheduledUseAllowedAt !== null &&
          afterNeeds.briefingNoticeReasons.length === 3,
        "switch: needs_reconnect keeps consent"
      );
      const refusedWhenNeeds = await expectError(() =>
        setPlanScheduledUse(userId, providerId, true)
      );
      checks.check(
        unwrapPlanError(refusedWhenNeeds)?.reason === "reauthorization_required",
        "switch: turning on while needs_reconnect is refused"
      );

      await connectSameAccount();
      const afterSame = await readPlanRow();
      checks.check(
        afterSame.status === "connected" &&
          afterSame.scheduledUseAllowedAt?.getTime() ===
            afterNeeds.scheduledUseAllowedAt?.getTime() &&
          JSON.stringify(afterSame.briefingNoticeReasons) ===
            JSON.stringify(["usage_limit"]),
        "switch: same-account sign-in keeps consent and drops only auth notice reasons"
      );

      const started = await startPlanSignIn(userId, providerId);
      const reg = mock.registerAuthorization(started.url, {
        subject: "mock-subject-00099",
      });
      const changed = await completePlanSignIn(
        userId,
        providerId,
        reg.makeCallbackUrl()
      );
      const afterChange = await readPlanRow();
      checks.check(
        changed.accountChanged === true &&
          afterChange.scheduledUseAllowedAt === null &&
          afterChange.briefingNoticeReasons.length === 0 &&
          (await getPlanConnectionStatus(userId, providerId))
            .scheduledUseAllowed === false,
        "switch: account change clears consent and all notice reasons"
      );
      await connectSameAccount();
      const back = await readPlanRow();
      checks.check(
        back.status === "connected" && back.scheduledUseAllowedAt === null,
        "switch: reconnecting after an account change keeps the switch off"
      );
    }

    await assertScheduledRoutesSkip(
      "switch off: summary-only plan skips both cron routes",
      { summaryPlan: true, briefingPlan: false }
    );
    await assertScheduledRoutesSkip(
      "switch off: briefing-only plan skips both cron routes",
      { summaryPlan: false, briefingPlan: true }
    );
    await assertScheduledRoutesSkip(
      "switch off: both tasks on plan skip both cron routes",
      { summaryPlan: true, briefingPlan: true }
    );

    {
      await setTasks({ summaryPlan: true, briefingPlan: true });
      await setConsent(false);
      await setArticles(3);
      await deleteDigests();
      queueCompleteDigestResponses(3);
      const before = mock.state.responseCount;
      const result = await generateAndStoreDigest({
        userId,
        hours: 24,
        source: "web",
        trigger: "manual",
        language: "en",
      });
      checks.check(
        result.ok &&
          result.incompleteReason === null &&
          mock.state.responseCount === before + 2 &&
          (await prisma.digest.count({ where: { userId } })) === 1,
        "switch off: manual briefing still runs"
      );
      await deleteDigests();
    }

    {
      await setTasks({ summaryPlan: false, briefingPlan: false });
      await setConsent(false);
      await setArticles(3);
      await deleteDigests();
      const slot = nextSlot();
      await configureWeb(slot.slot, true);
      await configureTelegram({ slot: null, active: false });
      other.reset();
      const planBefore = mock.state.responseCount;
      const web = await callWebCron();
      const digest = await prisma.digest.findFirst({
        where: { userId, source: "scheduled" },
        orderBy: { createdAt: "desc" },
      });
      checks.check(
        web.status === 200 &&
          (web.body.data?.generated ?? 0) === 1 &&
          Boolean(digest) &&
          digest?.incompleteReason === null &&
          mock.state.responseCount === planBefore &&
          other.requests() > 0,
        "switch off: scheduled briefing runs when neither task uses a plan model"
      );
      await deleteDigests();
    }

    // ── B. switch on complete briefings ──────────────────────────────
    {
      await setTasks({ summaryPlan: true, briefingPlan: true });
      await setConsent(true);
      checks.check(
        (await isScheduledBriefingPlanBlocked(userId)) === false,
        "switch on: scheduled briefing is not blocked"
      );
      await setArticles(3);
      await deleteDigests();
      await configureTelegram({ slot: null, active: false });
      const slot = nextSlot();
      await configureWeb(slot.slot, true);
      queueCompleteDigestResponses(3);
      const before = mock.state.responseCount;
      const notices = noticeSnapshot(rec);
      const web = await callWebCron();
      const digest = await prisma.digest.findFirst({
        where: { userId, source: "scheduled" },
        orderBy: { createdAt: "desc" },
      });
      checks.check(
        web.status === 200 &&
          (web.body.data?.generated ?? 0) === 1 &&
          mock.state.responseCount === before + 2 &&
          Boolean(digest) &&
          digest?.incompleteReason === null &&
          sameSnapshot(noticeSnapshot(rec), notices),
        "switch on: complete scheduled web briefing is saved"
      );

      await setArticles(3);
      await deleteDigests();
      await configureWeb(null, false, false);
      const tgSlot = nextSlot();
      await configureTelegram({
        slot: tgSlot.slot,
        active: true,
        lastDigestSentDate: null,
      });
      queueCompleteDigestResponses(3);
      const beforeTg = mock.state.responseCount;
      const msgStart = rec.telegramMessages.length;
      const tg = await callTelegramCron();
      const tgDigest = await prisma.digest.findFirst({
        where: { userId, source: "telegram" },
        orderBy: { createdAt: "desc" },
      });
      const tgMessages = rec.telegramMessages
        .slice(msgStart)
        .map((m) => m.text)
        .join("\n");
      checks.check(
        tg.status === 200 &&
          (tg.body.data?.sent ?? 0) === 1 &&
          mock.state.responseCount === beforeTg + 2 &&
          Boolean(tgDigest) &&
          tgDigest?.incompleteReason === null &&
          tgMessages.includes("DAILY BRIEFING") &&
          tgMessages.includes("batch 1 headline") &&
          sameSnapshot(noticeSnapshot(rec), notices),
        "switch on: complete scheduled Telegram briefing is sent"
      );
      await deleteDigests();
    }

    // ── C. briefing cut short by the plan usage limit ────────────────
    await setTasks({ summaryPlan: true, briefingPlan: true });
    await setConsent(true);
    await setPushEnabled(true);
    await configureTelegram({ slot: null, active: false });
    await resetNotices();

    {
      await setArticles(55);
      await deleteDigests();
      const slot = nextSlot();
      await configureWeb(slot.slot, true);
      queueUsageLimit();
      const before = mock.state.responseCount;
      const notices = noticeSnapshot(rec);
      other.reset();
      const web = await callWebCron();
      const row = await readPlanRow();
      const ai = await prisma.aISettings.findUniqueOrThrow({ where: { userId } });
      const lastPush = rec.pushPayloads[rec.pushPayloads.length - 1]?.payload;
      checks.check(
        web.status === 200 &&
          (web.body.data?.generated ?? 0) === 0 &&
          mock.state.responseCount === before + 1 &&
          (await prisma.digest.count({ where: { userId } })) === 0 &&
          rec.pushPayloads.length === notices.push + 1 &&
          telegramNoticeCount(rec) === notices.telegram &&
          ai.lastPlanFailedSlot === slot.key &&
          row.briefingNoticeReasons.includes("usage_limit") &&
          lastPush?.title === NOTICE_TITLE &&
          Boolean(lastPush?.body?.includes("usage limit")) &&
          Boolean(lastPush?.body?.includes("next scheduled time")) &&
          lastPush?.url === "/briefing" &&
          other.requests() === 0,
        "usage limit: first scoring batch fails, stores slot and notifies once",
        `push=${JSON.stringify(lastPush)}`
      );
      const beforeSecond = mock.state.responseCount;
      const noticesSecond = noticeSnapshot(rec);
      const webSecond = await callWebCron();
      checks.check(
        webSecond.status === 200 &&
          mock.state.responseCount === beforeSecond &&
          sameSnapshot(noticeSnapshot(rec), noticesSecond) &&
          (webSecond.body.data?.skipped ?? 0) >= 1,
        "failed slot: second web tick sends no request or notification"
      );
    }

    {
      await runCompleteManualBriefing(3);
      const recovered = await readPlanRow();
      checks.check(
        recovered.briefingNoticeReasons.length === 0,
        "recovery: complete briefing clears all notice reasons"
      );
      await setArticles(55);
      await deleteDigests();
      const slot = nextSlot();
      await configureWeb(slot.slot, true);
      queueScoring();
      queueUsageLimit();
      const before = mock.state.responseCount;
      const notices = noticeSnapshot(rec);
      other.reset();
      const web = await callWebCron();
      const ai = await prisma.aISettings.findUniqueOrThrow({ where: { userId } });
      checks.check(
        web.status === 200 &&
          (web.body.data?.generated ?? 0) === 0 &&
          mock.state.responseCount === before + 2 &&
          (await prisma.digest.count({ where: { userId } })) === 0 &&
          rec.pushPayloads.length === notices.push + 1 &&
          ai.lastPlanFailedSlot === slot.key &&
          other.requests() === 0,
        "usage limit: later scoring batch stops at once without a digest"
      );
    }

    {
      await runCompleteManualBriefing(3);
      await setArticles(55);
      await deleteDigests();
      const slot = nextSlot();
      await configureWeb(slot.slot, true);
      queueScoring();
      queueScoring();
      queueUsageLimit();
      const before = mock.state.responseCount;
      const notices = noticeSnapshot(rec);
      other.reset();
      const web = await callWebCron();
      const ai = await prisma.aISettings.findUniqueOrThrow({ where: { userId } });
      checks.check(
        web.status === 200 &&
          (web.body.data?.generated ?? 0) === 0 &&
          mock.state.responseCount === before + 3 &&
          (await prisma.digest.count({ where: { userId } })) === 0 &&
          rec.pushPayloads.length === notices.push + 1 &&
          ai.lastPlanFailedSlot === slot.key &&
          other.requests() === 0,
        "usage limit: first writing batch with nothing written fails and notifies once"
      );
    }

    {
      await runCompleteManualBriefing(3);
      await setArticles(55);
      await deleteDigests();
      const slot = nextSlot();
      await configureWeb(slot.slot, true);
      queueScoring();
      queueScoring();
      queueText(
        JSON.stringify({
          items: [
            {
              headline: "Saved partial item",
              summary: "Partial summary",
              impact: "high",
              url: "https://example.test/partial",
              tags: ["partial"],
            },
          ],
        })
      );
      queueUsageLimit();
      const before = mock.state.responseCount;
      const notices = noticeSnapshot(rec);
      other.reset();
      const web = await callWebCron();
      const digest = await prisma.digest.findFirst({
        where: { userId, source: "scheduled" },
        orderBy: { createdAt: "desc" },
      });
      const structured = digest?.structured as unknown as
        | Array<{ items?: Array<{ headline?: string }> }>
        | undefined;
      const row = await readPlanRow();
      checks.check(
        web.status === 200 &&
          (web.body.data?.generated ?? 0) === 1 &&
          mock.state.responseCount === before + 4 &&
          Boolean(digest) &&
          digest?.incompleteReason === "usage_limit" &&
          structured?.[0]?.items?.[0]?.headline === "Saved partial item" &&
          Boolean(digest?.htmlDigest?.includes(INCOMPLETE_SENTENCE)) &&
          sameSnapshot(noticeSnapshot(rec), notices) &&
          row.briefingNoticeReasons.length === 0 &&
          other.requests() === 0,
        "usage limit: second writing batch saves earlier items marked incomplete without notifying"
      );
      if (digest) {
        const req = new NextRequest(
          `http://localhost/api/internal/digest?date=${encodeURIComponent(digest.date)}`,
          {
            headers: {
              authorization: `Bearer ${process.env.CRON_SECRET}`,
            },
          }
        );
        const res = await internalDigestGet(req);
        const body = (await res.json()) as {
          data?: Array<{
            id?: string;
            incompleteReason?: string | null;
            htmlDigest?: string | null;
          }>;
        };
        const item = body.data?.find((d) => d.id === digest.id);
        checks.check(
          item?.incompleteReason === "usage_limit" &&
            Boolean(item?.htmlDigest?.includes(INCOMPLETE_SENTENCE)),
          "usage limit: internal digest API reports incompleteReason"
        );
      }
    }

    {
      // Reuse the incomplete digest from the previous scenario on Telegram.
      const beforeCount = await prisma.digest.count({ where: { userId } });
      await configureWeb(null, false, false);
      const tgSlot = nextSlot();
      await configureTelegram({
        slot: tgSlot.slot,
        active: true,
        lastDigestSentDate: null,
      });
      const before = mock.state.responseCount;
      const msgStart = rec.telegramMessages.length;
      const notices = noticeSnapshot(rec);
      const tg = await callTelegramCron();
      const msgs = rec.telegramMessages
        .slice(msgStart)
        .map((m) => m.text)
        .join("\n");
      checks.check(
        tg.status === 200 &&
          (tg.body.data?.sent ?? 0) === 1 &&
          beforeCount >= 1 &&
          mock.state.responseCount === before &&
          msgs.includes("DAILY BRIEFING") &&
          msgs.includes(INCOMPLETE_SENTENCE) &&
          sameSnapshot(noticeSnapshot(rec), notices),
        "usage limit: Telegram reusing saved web digest shows incomplete notice"
      );
      await deleteDigests();
    }

    {
      await setConsent(false);
      await setArticles(55);
      await deleteDigests();
      await resetNotices();
      queueScoring();
      queueScoring();
      queueWriting("manual batch 1");
      queueUsageLimit();
      const before = mock.state.responseCount;
      const notices = noticeSnapshot(rec);
      const result = await generateAndStoreDigest({
        userId,
        hours: 24,
        source: "web",
        trigger: "manual",
        language: "en",
      });
      const digest = await prisma.digest.findFirst({
        where: { userId },
        orderBy: { createdAt: "desc" },
      });
      checks.check(
        result.ok &&
          result.incompleteReason === "usage_limit" &&
          result.html.includes(INCOMPLETE_SENTENCE) &&
          mock.state.responseCount === before + 4 &&
          digest?.incompleteReason === "usage_limit" &&
          sameSnapshot(noticeSnapshot(rec), notices),
        "usage limit: manual briefing with switch off is saved as incomplete"
      );
      await deleteDigests();
      await setConsent(true);
    }

    {
      await setTasks({ summaryPlan: true, briefingPlan: true });
      await setConsent(true);
      const before = mock.state.responseCount;
      queueScoring();
      queueWriting("Cat A item");
      queueUsageLimit();
      const result = await generateCategorizedDigest(
        [
          {
            categoryName: "Cat A",
            articles: [
              {
                title: "Alpha story",
                summary: "Alpha summary",
                feedTitle: "Feed",
                url: "https://example.test/alpha",
              },
            ],
          },
          {
            categoryName: "Cat B",
            articles: [
              {
                title: "Beta story",
                summary: "Beta summary",
                feedTitle: "Feed",
                url: "https://example.test/beta",
              },
            ],
          },
        ],
        "en",
        userId
      );
      checks.check(
        result !== null &&
          result.incompleteReason === "usage_limit" &&
          result.sections.length === 1 &&
          result.sections[0].categoryName === "Cat A" &&
          result.sections[0].items[0]?.headline === "Cat A item headline" &&
          mock.state.responseCount === before + 3,
        "usage limit: categorized digest keeps earlier categories and stops on a later category"
      );
    }

    // ── D. notifications and dedupe ──────────────────────────────────
    {
      await resetNotices();
      await configureTelegram({ slot: null, active: false });
      await setPushEnabled(false);
      const snapshot0 = noticeSnapshot(rec);
      await notifyPlanBriefingFailure(userId, "usage_limit");
      const row = await readPlanRow();
      checks.check(
        sameSnapshot(noticeSnapshot(rec), snapshot0) &&
          !row.briefingNoticeReasons.includes("usage_limit"),
        "notify: no channel enabled leaves the reason unmarked"
      );
      await setPushEnabled(true);
      await notifyPlanBriefingFailure(userId, "usage_limit");
      const row2 = await readPlanRow();
      checks.check(
        rec.pushPayloads.length === snapshot0.push + 1 &&
          telegramNoticeCount(rec) === snapshot0.telegram &&
          row2.briefingNoticeReasons.includes("usage_limit"),
        "notify: failure after enabling a channel notifies once"
      );
    }

    {
      await resetNotices();
      await configureTelegram({ slot: null, active: true });
      await setPushEnabled(true);
      let snapshot = noticeSnapshot(rec);
      rec.flags.failTelegram = true;
      await notifyPlanBriefingFailure(userId, "usage_limit");
      rec.flags.failTelegram = false;
      let row = await readPlanRow();
      checks.check(
        rec.pushPayloads.length === snapshot.push + 1 &&
          telegramNoticeCount(rec) === snapshot.telegram &&
          row.briefingNoticeReasons.includes("usage_limit"),
        "notify: Telegram failure still delivers push and marks"
      );
      await resetNotices();
      snapshot = noticeSnapshot(rec);
      rec.flags.failPush = true;
      await notifyPlanBriefingFailure(userId, "usage_limit");
      rec.flags.failPush = false;
      row = await readPlanRow();
      checks.check(
        telegramNoticeCount(rec) === snapshot.telegram + 1 &&
          rec.pushPayloads.length === snapshot.push &&
          row.briefingNoticeReasons.includes("usage_limit"),
        "notify: push failure still delivers Telegram and marks"
      );
    }

    {
      await resetNotices();
      const snapshot = noticeSnapshot(rec);
      await notifyPlanBriefingFailure(userId, "model_unavailable");
      await notifyPlanBriefingFailure(userId, "temporary");
      const row = await readPlanRow();
      checks.check(
        sameSnapshot(noticeSnapshot(rec), snapshot) &&
          row.briefingNoticeReasons.length === 0,
        "notify: model_unavailable and temporary do not notify or mark"
      );
    }

    {
      await resetNotices();
      await configureTelegram({ slot: null, active: true });
      await setPushEnabled(true);
      const snapshot = noticeSnapshot(rec);
      await Promise.all([
        notifyPlanBriefingFailure(userId, "usage_limit"),
        notifyPlanBriefingFailure(userId, "usage_limit"),
        notifyPlanBriefingFailure(userId, "usage_limit"),
      ]);
      const row = await readPlanRow();
      checks.check(
        telegramNoticeCount(rec) === snapshot.telegram + 1 &&
          rec.pushPayloads.length === snapshot.push + 1 &&
          JSON.stringify(row.briefingNoticeReasons) ===
            JSON.stringify(["usage_limit"]),
        "notify: concurrent failures for the same reason send once per channel"
      );
    }

    {
      await setTasks({ summaryPlan: true, briefingPlan: true });
      await setConsent(true);
      await setArticles(3);
      await setPushEnabled(true);
      await resetNotices();
      await configureTelegram({ slot: null, active: true });
      await deleteDigests();
      const webSlot = nextSlot();
      await configureWeb(webSlot.slot, true);
      queueUsageLimit();
      const snapshot0 = noticeSnapshot(rec);
      const before = mock.state.responseCount;
      const web = await callWebCron();
      checks.check(
        web.status === 200 &&
          mock.state.responseCount === before + 1 &&
          telegramNoticeCount(rec) === snapshot0.telegram + 1 &&
          rec.pushPayloads.length === snapshot0.push + 1,
        "notify: web slot failure sends once per channel"
      );

      await deleteDigests();
      await configureWeb(null, false, false);
      const tgSlot = nextSlot();
      await configureTelegram({
        slot: tgSlot.slot,
        active: true,
        lastDigestSentDate: null,
      });
      queueUsageLimit();
      const beforeTg = mock.state.responseCount;
      const snapshot1 = noticeSnapshot(rec);
      const tg = await callTelegramCron();
      const tgRow = await prisma.telegramSettings.findUniqueOrThrow({
        where: { userId },
      });
      checks.check(
        tg.status === 200 &&
          mock.state.responseCount === beforeTg + 1 &&
          sameSnapshot(noticeSnapshot(rec), snapshot1) &&
          tgRow.lastDigestSentDate === tgSlot.key,
        "notify: Telegram slot failure for the same reason is deduplicated and keeps the slot claimed"
      );

      await deleteDigests();
      const laterSlot = nextSlot();
      await configureWeb(laterSlot.slot, true);
      queueUsageLimit();
      const beforeLater = mock.state.responseCount;
      const snapshot2 = noticeSnapshot(rec);
      await callWebCron();
      checks.check(
        mock.state.responseCount === beforeLater + 1 &&
          sameSnapshot(noticeSnapshot(rec), snapshot2),
        "notify: a later slot with the same reason sends nothing"
      );
    }

    {
      await setArticles(3);
      await deleteDigests();
      const slot = nextSlot();
      await configureWeb(slot.slot, true);
      await configureTelegram({ slot: null, active: true });
      queueCompleteDigestResponses(3);
      const before = mock.state.responseCount;
      const web = await callWebCron();
      const rowAfter = await readPlanRow();
      checks.check(
        web.status === 200 &&
          (web.body.data?.generated ?? 0) === 1 &&
          mock.state.responseCount === before + 2 &&
          rowAfter.briefingNoticeReasons.length === 0,
        "notify: complete scheduled briefing clears all notice reasons"
      );
      await setArticles(3);
      await deleteDigests();
      const failSlot = nextSlot();
      await configureWeb(failSlot.slot, true);
      queueUsageLimit();
      const snapshot = noticeSnapshot(rec);
      const beforeFail = mock.state.responseCount;
      const webFail = await callWebCron();
      checks.check(
        webFail.status === 200 &&
          mock.state.responseCount === beforeFail + 1 &&
          telegramNoticeCount(rec) === snapshot.telegram + 1 &&
          rec.pushPayloads.length === snapshot.push + 1,
        "notify: failure after recovery notifies again"
      );
      await deleteDigests();
    }

    {
      const snapshot = noticeSnapshot(rec);
      await notifyPlanBriefingFailure(userId, "reauthorization_required");
      const row = await readPlanRow();
      checks.check(
        telegramNoticeCount(rec) === snapshot.telegram + 1 &&
          rec.pushPayloads.length === snapshot.push + 1 &&
          row.briefingNoticeReasons.includes("usage_limit") &&
          row.briefingNoticeReasons.includes("reauthorization_required"),
        "notify: a different reason notifies while another is stored"
      );
    }

    {
      await resetNotices();
      const s0 = noticeSnapshot(rec);
      await notifyPlanBriefingFailure(userId, "usage_limit");
      const s1 = noticeSnapshot(rec);
      await notifyPlanBriefingFailure(userId, "multiple_users");
      const s2 = noticeSnapshot(rec);
      await notifyPlanBriefingFailure(userId, "usage_limit");
      const s3 = noticeSnapshot(rec);
      const row = await readPlanRow();
      checks.check(
        s1.telegram === s0.telegram + 1 &&
          s1.push === s0.push + 1 &&
          s2.telegram === s1.telegram + 1 &&
          s2.push === s1.push + 1 &&
          sameSnapshot(s3, s2) &&
          JSON.stringify(row.briefingNoticeReasons) ===
            JSON.stringify(["usage_limit"]),
        "notify: usage_limit -> multiple_users -> usage_limit does not repeat the limit notice"
      );
    }

    {
      await resetNotices();
      await setTasks({ summaryPlan: true, briefingPlan: true });
      await setConsent(true);
      await setArticles(3);
      await setPushEnabled(true);
      let snapshot = noticeSnapshot(rec);
      const second1 = await prisma.user.create({
        data: {
          username: `plan_test_multi_${crypto.randomUUID().slice(0, 8)}`,
          name: "Multi one",
          password: "not-a-real-password",
          role: "user",
        },
        select: { id: true },
      });
      await deleteDigests();
      const slot1 = nextSlot();
      await configureWeb(slot1.slot, true);
      await configureTelegram({ slot: null, active: true });
      const beforeReq = mock.state.responseCount;
      const web1 = await callWebCron();
      const row1 = await readPlanRow();
      checks.check(
        web1.status === 200 &&
          mock.state.responseCount === beforeReq &&
          telegramNoticeCount(rec) === snapshot.telegram + 1 &&
          rec.pushPayloads.length === snapshot.push + 1 &&
          row1.briefingNoticeReasons.includes("multiple_users") &&
          (web1.body.data?.generated ?? 0) === 0,
        "notify: multiple_users failure notifies once without a model request"
      );
      await prisma.user.delete({ where: { id: second1.id } });
      await callWebCron();
      const rowRecovered = await readPlanRow();
      checks.check(
        !rowRecovered.briefingNoticeReasons.includes("multiple_users"),
        "notify: cron tick clears multiple_users once the instance has one user"
      );
      snapshot = noticeSnapshot(rec);
      const second2 = await prisma.user.create({
        data: {
          username: `plan_test_multi_${crypto.randomUUID().slice(0, 8)}`,
          name: "Multi two",
          password: "not-a-real-password",
          role: "user",
        },
        select: { id: true },
      });
      await setArticles(3);
      await deleteDigests();
      const slot2 = nextSlot();
      await configureWeb(slot2.slot, true);
      const beforeReq2 = mock.state.responseCount;
      const web2 = await callWebCron();
      const row2 = await readPlanRow();
      checks.check(
        web2.status === 200 &&
          mock.state.responseCount === beforeReq2 &&
          telegramNoticeCount(rec) === snapshot.telegram + 1 &&
          rec.pushPayloads.length === snapshot.push + 1 &&
          row2.briefingNoticeReasons.includes("multiple_users"),
        "notify: multiple_users notifies again after recovery"
      );
      await prisma.user.delete({ where: { id: second2.id } });
      await callWebCron();
    }

    // ── E. failed slots and notifications across a fresh process ─────
    {
      await setTasks({ summaryPlan: true, briefingPlan: true });
      await setConsent(true);
      await setPushEnabled(true);
      await setArticles(3);
      await deleteDigests();
      await configureTelegram({ slot: null, active: true });
      await resetNotices();

      const webSlot = nextSlot();
      await configureWeb(webSlot.slot, true);
      queueUsageLimit();
      const beforeFail = mock.state.responseCount;
      const failWeb = await callWebCron();
      const afterFail = mock.state.responseCount;
      const rowFail = await readPlanRow();
      const retryBefore = mock.state.responseCount;
      const childWebRetry = await ctx.spawnChild(["web"]);
      checks.check(
        failWeb.status === 200 &&
          afterFail === beforeFail + 1 &&
          rowFail.briefingNoticeReasons.includes("usage_limit") &&
          childWebRetry.ok &&
          childWebRetry.result?.status === 200 &&
          mock.state.responseCount === retryBefore &&
          childWebRetry.result?.pushNotices === 0 &&
          childWebRetry.result?.telegramNotices === 0,
        "restart: web failed slot is not retried in a fresh process",
        childWebRetry.ok ? undefined : childWebRetry.output
      );

      await deleteDigests();
      await configureWeb(null, false, false);
      const tgSlot = nextSlot();
      await configureTelegram({
        slot: tgSlot.slot,
        active: true,
        lastDigestSentDate: null,
      });
      queueUsageLimit();
      const tgBefore = mock.state.responseCount;
      const failTg = await callTelegramCron();
      const tgAfter = mock.state.responseCount;
      const tgRow = await prisma.telegramSettings.findUniqueOrThrow({
        where: { userId },
      });
      const childTgRetry = await ctx.spawnChild(["telegram"]);
      checks.check(
        failTg.status === 200 &&
          tgAfter === tgBefore + 1 &&
          tgRow.lastDigestSentDate === tgSlot.key &&
          childTgRetry.ok &&
          childTgRetry.result?.status === 200 &&
          mock.state.responseCount === tgAfter &&
          childTgRetry.result?.pushNotices === 0 &&
          childTgRetry.result?.telegramNotices === 0,
        "restart: Telegram failed slot is not retried in a fresh process",
        childTgRetry.ok ? undefined : childTgRetry.output
      );

      await deleteDigests();
      const webSlot2 = nextSlot();
      await configureWeb(webSlot2.slot, true);
      await configureTelegram({ slot: null, active: true });
      queueUsageLimit();
      const childBefore = mock.state.responseCount;
      const childFailDedup = await ctx.spawnChild(["web"]);
      checks.check(
        childFailDedup.ok &&
          childFailDedup.result?.status === 200 &&
          mock.state.responseCount === childBefore + 1 &&
          childFailDedup.result?.pushNotices === 0 &&
          childFailDedup.result?.telegramNotices === 0,
        "restart: persisted notice reason prevents a duplicate notification in a fresh process",
        childFailDedup.ok ? undefined : childFailDedup.output
      );

      await deleteDigests();
      await configureWeb(null, false, false);
      const tgSlot2 = nextSlot();
      await configureTelegram({
        slot: tgSlot2.slot,
        active: true,
        lastDigestSentDate: null,
      });
      queueUsageLimit();
      const childTgBefore = mock.state.responseCount;
      const childTgFailDedup = await ctx.spawnChild(["telegram"]);
      checks.check(
        childTgFailDedup.ok &&
          childTgFailDedup.result?.status === 200 &&
          mock.state.responseCount === childTgBefore + 1 &&
          childTgFailDedup.result?.pushNotices === 0 &&
          childTgFailDedup.result?.telegramNotices === 0,
        "restart: Telegram failure notice is deduplicated across processes",
        childTgFailDedup.ok ? undefined : childTgFailDedup.output
      );
    }

    // ── F. removing the plan provider removes its connection row ────
    {
      await prisma.aIProvider.delete({ where: { id: providerId } });
      const gone = await prisma.chatGPTPlanConnection.findUnique({
        where: { providerId },
      });
      checks.check(
        gone === null,
        "switch: removing the provider deletes its connection row and consent"
      );
    }
  } finally {
    rec.restore();
    await other.close().catch(() => {});
  }
}

/**
 * Runs one cron route in a fresh process for the restart scenarios.
 */
export async function runBriefingChild(args: string[]): Promise<{
  route: string;
  status: number;
  body: unknown;
  telegramNotices: number;
  pushNotices: number;
}> {
  const route = args[0] ?? "web";
  const rec = installRecorders();
  try {
    const path =
      route === "telegram" ? "/api/cron/digest" : "/api/cron/web-digest";
    const req = new NextRequest(`http://localhost${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    const res = route === "telegram" ? await telegramDigestCron(req) : await webDigestCron(req);
    const body = await res.json();
    return {
      route,
      status: res.status,
      body,
      telegramNotices: telegramNoticeCount(rec),
      pushNotices: rec.pushPayloads.length,
    };
  } finally {
    rec.restore();
  }
}
