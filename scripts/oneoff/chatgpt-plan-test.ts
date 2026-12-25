/**
 * Permanent mock test for the ChatGPT plan connection.
 *
 * Refuses to run unless DATABASE_URL points at a loopback test database whose
 * name ends in `_test` on a port other than 5432. Never touches the real data.
 *
 * Usage:
 *   npx tsx scripts/oneoff/chatgpt-plan-test.ts
 */

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { generateText, isStepCount, streamText, tool } from "ai";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { decryptSecret } from "@/lib/settings";
import {
  CHATGPT_PLAN_KIND,
  PLAN_TOOL_NAMESPACE,
  USAGE_LIMIT_CODE,
  USAGE_URL,
  resolvePlanEndpoints,
} from "@/lib/ai/chatgpt-plan";
import { Checks } from "./chatgpt-plan-test/checks";
import {
  MOCK_ISSUED_CLIENT_ID,
  buildStreamEvents,
  createMockServer,
} from "./chatgpt-plan-test/mock-server";
import {
  getPlanModelForUser,
  listPlanModels,
  startPlanSignIn,
  completePlanSignIn,
  disconnectPlan,
  getPlanConnectionStatus,
} from "@/lib/ai/chatgpt-plan/service";
import { ensurePlanAccessToken } from "@/lib/ai/chatgpt-plan/store";
import {
  PlanError,
  LoginError,
  unwrapPlanError,
} from "@/lib/ai/chatgpt-plan/errors";
import {
  resolveChatModel,
  resolveChatModelWithPrecedence,
  isTaskUsingPlanModel,
} from "@/lib/ai/registry";
import { runTask } from "@/lib/ai/summarizer";
import { runCompaction } from "@/lib/ai/conversation/compaction";
import {
  buildContinuationAssistantMessages,
  buildConversationMessages,
} from "@/lib/ai/conversation/prompt";
import type { StoredMessagePart } from "@/lib/ai/conversation/budget";
import {
  generateAndStoreDigest,
  isScheduledBriefingPlanBlocked,
} from "@/lib/ai/digest-service";
import { buildAndSendDigest } from "@/lib/telegram/digest-builder";
import { createToolContext } from "@/lib/ai/tools/types";
import { buildToolSet } from "@/lib/ai/tools/registry";
import { createStepToolBudget } from "@/lib/ai/tools/helpers";
import {
  runBriefingChild,
  runBriefingScenarios,
} from "./chatgpt-plan-test/briefing-scenarios";

function assertSafeTestDatabase(): string {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  const host = url.hostname.toLowerCase();
  const loopback =
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]";
  if (!loopback) {
    throw new Error(
      `Refusing to run: DATABASE_URL host "${url.hostname}" is not loopback`
    );
  }
  if (!url.port || url.port === "5432") {
    throw new Error(
      "Refusing to run: DATABASE_URL must use a test port other than 5432"
    );
  }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `Refusing to run: database name "${dbName}" does not end in _test`
    );
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to run in production");
  }
  return dbName;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await sleep(20);
  }
  return false;
}

function planReason(err: unknown): string {
  const p = unwrapPlanError(err);
  if (p) return p.reason;
  if (err instanceof LoginError) return `login:${err.reason}`;
  if (err instanceof PlanError) return err.reason;
  return err instanceof Error ? `error:${err.name}` : "unknown";
}

async function expectFailure(
  fn: () => Promise<unknown>
): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err;
  }
}

async function cleanupDatabase(): Promise<void> {
  await prisma.user.deleteMany();
  await prisma.appSettings.deleteMany();
}

async function createUser(username: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      username,
      name: username,
      password: "not-a-real-password",
      role: "admin",
    },
    select: { id: true },
  });
  return user.id;
}

async function createPlanProvider(userId: string): Promise<string> {
  const provider = await prisma.aIProvider.create({
    data: {
      userId,
      name: "ChatGPT plan",
      kind: CHATGPT_PLAN_KIND,
      source: "user",
      planConnection: {
        create: { hostId: `urn:uuid:${crypto.randomUUID()}` },
      },
    },
    select: { id: true },
  });
  return provider.id;
}

async function enablePlanModel(
  userId: string,
  providerId: string,
  modelId: string
): Promise<{ id: string; modelId: string }> {
  const { planModel, capabilities } = await getPlanModelForUser(
    userId,
    providerId,
    modelId
  );
  return prisma.aIModel.create({
    data: {
      providerId,
      modelId,
      displayName: planModel.displayName,
      contextLength: capabilities.contextLength,
      maxOutput: capabilities.maxOutput,
      reasoningStyle: capabilities.reasoningStyle,
      effortValues: capabilities.effortValues,
      supportsTools: capabilities.supportsTools,
      capabilitySource: "plan",
      defaultEffort: capabilities.defaultEffort,
      available: true,
    },
    select: { id: true, modelId: true },
  });
}

async function createOtherProviderModel(
  userId: string
): Promise<{ providerId: string; modelId: string }> {
  const provider = await prisma.aIProvider.create({
    data: {
      userId,
      name: "Other",
      kind: "openai-compatible",
      source: "user",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: null,
    },
    select: { id: true },
  });
  const model = await prisma.aIModel.create({
    data: {
      providerId: provider.id,
      modelId: "other-model",
      contextLength: 128000,
      maxOutput: 8192,
      reasoningStyle: null,
      effortValues: [],
      supportsTools: true,
      capabilitySource: "manual",
      defaultEffort: "medium",
    },
    select: { id: true },
  });
  return { providerId: provider.id, modelId: model.id };
}

async function connectPlan(userId: string, providerId: string): Promise<void> {
  const mock = await getActiveMock();
  const started = await startPlanSignIn(userId, providerId);
  const reg = mock.registerAuthorization(started.url);
  await completePlanSignIn(userId, providerId, reg.makeCallbackUrl());
}

let activeMock: Awaited<ReturnType<typeof createMockServer>> | null = null;
async function getActiveMock() {
  if (!activeMock) throw new Error("Mock server not started");
  return activeMock;
}

async function expireAccessToken(providerId: string): Promise<void> {
  await prisma.chatGPTPlanConnection.update({
    where: { providerId },
    data: { accessTokenExpiresAt: new Date(Date.now() - 1000) },
  });
}

async function readPlanRow(providerId: string) {
  return prisma.chatGPTPlanConnection.findUniqueOrThrow({
    where: { providerId },
  });
}

async function decryptMaybe(value: string | null): Promise<string | null> {
  if (!value) return null;
  try {
    return decryptSecret(value);
  } catch {
    return null;
  }
}

async function spawnRefreshChild(
  userId: string,
  providerId: string
): Promise<{ ok: boolean; reason?: string; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.platform === "win32" ? "npx.cmd" : "npx",
      ["--no-install", "tsx", __filename, "--child-refresh", userId, providerId],
      {
        cwd: process.cwd(),
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", () => {
      clearTimeout(timeout);
      const line = stdout
        .split(/\r?\n/)
        .find((l) => l.startsWith("CHILD_RESULT "));
      if (line) {
        try {
          const parsed = JSON.parse(line.slice("CHILD_RESULT ".length)) as {
            ok?: boolean;
            reason?: string;
          };
          resolve({
            ok: parsed.ok === true,
            reason: parsed.reason,
            output: stdout + stderr,
          });
          return;
        } catch {
          /* fall through */
        }
      }
      resolve({
        ok: false,
        reason: "child-failed",
        output: stdout + stderr,
      });
    });
  });
}

async function spawnBriefingChild(
  args: string[]
): Promise<{
  ok: boolean;
  result?: Record<string, unknown>;
  output: string;
}> {
  return new Promise((resolve) => {
    const child = spawn(
      process.platform === "win32" ? "npx.cmd" : "npx",
      ["--no-install", "tsx", __filename, "--child-briefing", ...args],
      {
        cwd: process.cwd(),
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", () => {
      clearTimeout(timeout);
      const line = stdout
        .split(/\r?\n/)
        .find((l) => l.startsWith("CHILD_RESULT "));
      if (line) {
        try {
          const parsed = JSON.parse(line.slice("CHILD_RESULT ".length)) as Record<
            string,
            unknown
          > & { ok?: boolean };
          resolve({ ok: parsed.ok === true, result: parsed, output: stdout + stderr });
          return;
        } catch {
          /* fall through */
        }
      }
      resolve({ ok: false, output: stdout + stderr });
    });
  });
}

function mergeMeta(
  existing: StoredMessagePart["providerMetadata"],
  incoming: unknown
): StoredMessagePart["providerMetadata"] {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    return existing;
  }
  let sanitized: Record<string, Record<string, unknown>>;
  try {
    sanitized = JSON.parse(JSON.stringify(incoming)) as Record<
      string,
      Record<string, unknown>
    >;
  } catch {
    return existing;
  }
  const merged: Record<string, Record<string, unknown>> = existing
    ? { ...existing }
    : {};
  for (const [key, val] of Object.entries(sanitized)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      merged[key] = { ...(merged[key] ?? {}), ...val };
    }
  }
  return merged;
}

type StreamLike = { fullStream: AsyncIterable<unknown> };

async function collectStream(result: StreamLike): Promise<{
  parts: StoredMessagePart[];
  text: string;
  error: Error | null;
  stoppedBy: string | null;
  finishReason: string | null;
}> {
  const parts: StoredMessagePart[] = [];
  let activeReasoningIndex = -1;
  let activeTextIndex = -1;
  let currentStep = 0;
  let sawToolCall = false;
  const toolStepByCallId = new Map<string, number>();
  let error: Error | null = null;
  let stoppedBy: string | null = null;
  let finishReason: string | null = null;
  try {
    for await (const rawPart of result.fullStream) {
      const p = rawPart as unknown as Record<string, unknown>;
      const type = p.type;
      if (type === "reasoning-start") {
        const meta = mergeMeta(undefined, p.providerMetadata);
        activeReasoningIndex =
          parts.push({
            type: "reasoning",
            text: "",
            stepIndex: currentStep,
            ...(meta ? { providerMetadata: meta } : {}),
          }) - 1;
      } else if (type === "reasoning-delta") {
        if (activeReasoningIndex < 0) {
          activeReasoningIndex =
            parts.push({
              type: "reasoning",
              text: "",
              stepIndex: currentStep,
            }) - 1;
        }
        const target = parts[activeReasoningIndex];
        if (target && target.type === "reasoning") {
          target.text += typeof p.text === "string" ? p.text : "";
          const meta = mergeMeta(target.providerMetadata, p.providerMetadata);
          if (meta) target.providerMetadata = meta;
        }
      } else if (type === "reasoning-end") {
        if (activeReasoningIndex >= 0) {
          const target = parts[activeReasoningIndex];
          if (target && target.type === "reasoning") {
            const meta = mergeMeta(target.providerMetadata, p.providerMetadata);
            if (meta) target.providerMetadata = meta;
          }
        }
        activeReasoningIndex = -1;
      } else if (type === "text-start") {
        const meta = mergeMeta(undefined, p.providerMetadata);
        activeTextIndex =
          parts.push({
            type: "text",
            text: "",
            stepIndex: currentStep,
            ...(meta ? { providerMetadata: meta } : {}),
          }) - 1;
      } else if (type === "text-delta") {
        if (activeTextIndex < 0) {
          activeTextIndex =
            parts.push({
              type: "text",
              text: "",
              stepIndex: currentStep,
            }) - 1;
        }
        const target = parts[activeTextIndex];
        if (target && target.type === "text") {
          target.text += typeof p.text === "string" ? p.text : "";
          const meta = mergeMeta(target.providerMetadata, p.providerMetadata);
          if (meta) target.providerMetadata = meta;
        }
      } else if (type === "text-end") {
        if (activeTextIndex >= 0) {
          const target = parts[activeTextIndex];
          if (target && target.type === "text") {
            const meta = mergeMeta(target.providerMetadata, p.providerMetadata);
            if (meta) target.providerMetadata = meta;
          }
        }
        activeTextIndex = -1;
      } else if (type === "tool-call") {
        sawToolCall = true;
        const toolCallId = String(p.toolCallId ?? "");
        const toolName = String(p.toolName ?? "");
        if (!toolCallId || !toolName) continue;
        toolStepByCallId.set(toolCallId, currentStep);
        const meta = mergeMeta(undefined, p.providerMetadata);
        parts.push({
          type: "tool-call",
          toolCallId,
          toolName,
          input: p.input,
          stepIndex: currentStep,
          ...(meta ? { providerMetadata: meta } : {}),
        });
      } else if (type === "tool-result") {
        const toolCallId = String(p.toolCallId ?? "");
        const toolName = String(p.toolName ?? "");
        if (!toolCallId || !toolName) continue;
        if (parts.some((x) => x.type === "tool-result" && x.toolCallId === toolCallId)) {
          continue;
        }
        const meta = mergeMeta(undefined, p.providerMetadata);
        parts.push({
          type: "tool-result",
          toolCallId,
          toolName,
          output: p.output,
          stepIndex: toolStepByCallId.get(toolCallId) ?? currentStep,
          ...(meta ? { providerMetadata: meta } : {}),
        });
      } else if (type === "finish-step") {
        if (sawToolCall) {
          currentStep += 1;
          sawToolCall = false;
        }
      } else if (type === "finish") {
        stoppedBy = typeof p.stoppedBy === "string" ? p.stoppedBy : null;
        finishReason = typeof p.finishReason === "string" ? p.finishReason : null;
      } else if (type === "error") {
        const e = p.error;
        error =
          e instanceof Error
            ? (unwrapPlanError(e) ?? e)
            : (unwrapPlanError(e) ?? new Error("stream error"));
      }
    }
  } catch (err) {
    error = (err instanceof Error ? (unwrapPlanError(err) ?? err) : null) ?? new Error("stream failed");
  }
  const text = parts
    .filter((p): p is Extract<StoredMessagePart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");
  return { parts, text, error, stoppedBy, finishReason };
}

async function collectStreamError(
  result: StreamLike
): Promise<{ error: Error | null; finishReason: string | null; text: string }> {
  const collected = await collectStream(result);
  return {
    error: collected.error,
    finishReason: collected.finishReason,
    text: collected.text,
  };
}

// ── child mode ───────────────────────────────────────────────────────────

const briefingChildIndex = process.argv.indexOf("--child-briefing");
if (briefingChildIndex !== -1) {
  assertSafeTestDatabase();
  const childArgs = process.argv.slice(briefingChildIndex + 1);
  void (async () => {
    try {
      const result = await runBriefingChild(childArgs);
      console.log(`CHILD_RESULT ${JSON.stringify({ ok: true, ...result })}`);
      process.exit(0);
    } catch (err) {
      console.log(
        `CHILD_RESULT ${JSON.stringify({
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        })}`
      );
      process.exit(1);
    }
  })();
}

const childIndex = process.argv.indexOf("--child-refresh");
if (childIndex !== -1) {
  assertSafeTestDatabase();
  const userId = process.argv[childIndex + 1] ?? "";
  const providerId = process.argv[childIndex + 2] ?? "";
  void (async () => {
    try {
      await ensurePlanAccessToken({ userId, providerId });
      console.log(`CHILD_RESULT ${JSON.stringify({ ok: true })}`);
      process.exit(0);
    } catch (err) {
      console.log(
        `CHILD_RESULT ${JSON.stringify({ ok: false, reason: planReason(err) })}`
      );
      process.exit(1);
    }
  })();
}

async function runMain(): Promise<boolean> {
  assertSafeTestDatabase();
  const checks = new Checks();
  const mock = await createMockServer();
  activeMock = mock;
  process.env.CHATGPT_PLAN_AUTH_BASE_URL = mock.baseUrl;
  process.env.CHATGPT_PLAN_API_BASE_URL = mock.apiBase;
  const endpoints = resolvePlanEndpoints();
  checks.check(
    endpoints.authBase === mock.baseUrl && endpoints.apiBase === mock.apiBase,
    "config: loopback mock endpoint overrides accepted"
  );

  try {
    await cleanupDatabase();
    const userId = await createUser("plan_test_user");

    // ── sign-in, wrong state, reuse, wrong nonce, expired pending ────────
    {
      const providerId = await createPlanProvider(userId);
      const started = await startPlanSignIn(userId, providerId);
      const reg = mock.registerAuthorization(started.url);
      const callbackUrl = reg.makeCallbackUrl();
      const res = await completePlanSignIn(userId, providerId, callbackUrl);
      checks.check(
        res.accountChanged === false,
        "sign-in: first connection completes"
      );
      const row = await readPlanRow(providerId);
      checks.check(
        row.status === "connected" &&
          Boolean(row.accessToken) &&
          Boolean(row.refreshToken) &&
          Boolean(row.idToken) &&
          row.clientId !== MOCK_ISSUED_CLIENT_ID &&
          row.clientId?.includes(":") === true,
        "sign-in: tokens and issued client ID stored encrypted (not plaintext)"
      );
      const status = await getPlanConnectionStatus(userId, providerId);
      checks.check(
        status.status === "connected" && !JSON.stringify(status).includes("at_"),
        "status: connected DTO contains no token values"
      );

      // Wrong state does not consume the pending attempt.
      const reauth = await startPlanSignIn(userId, providerId);
      const reg2 = mock.registerAuthorization(reauth.url);
      const beforeExchanges = mock.state.codeExchanges;
      const wrongStateErr = await expectFailure(() =>
        completePlanSignIn(
          userId,
          providerId,
          reg2.makeCallbackUrl({ state: "wrong-state" })
        )
      );
      checks.check(
        planReason(wrongStateErr) === "login:state_mismatch" &&
          mock.state.codeExchanges === beforeExchanges,
        "sign-in: wrong state rejected before token exchange without consuming pending"
      );
      await completePlanSignIn(userId, providerId, reg2.makeCallbackUrl());
      checks.check(
        mock.state.codeExchanges === beforeExchanges + 1,
        "sign-in: correct URL still works after wrong state"
      );
      const reuseErr = await expectFailure(() =>
        completePlanSignIn(userId, providerId, reg2.makeCallbackUrl())
      );
      const exchangesAfterReuse = mock.state.codeExchanges;
      checks.check(
        planReason(reuseErr) === "login:no_pending" &&
          exchangesAfterReuse === beforeExchanges + 1,
        "sign-in: reused callback URL rejected, pending sign-in single use"
      );

      // Expired pending.
      const expiredStart = await startPlanSignIn(userId, providerId);
      const regExpired = mock.registerAuthorization(expiredStart.url);
      await prisma.chatGPTPlanConnection.update({
        where: { providerId },
        data: { pendingExpiresAt: new Date(Date.now() - 1000) },
      });
      const expiredErr = await expectFailure(() =>
        completePlanSignIn(userId, providerId, regExpired.makeCallbackUrl())
      );
      const afterExpired = await readPlanRow(providerId);
      checks.check(
        planReason(expiredErr) === "login:expired" &&
          afterExpired.pendingSignIn === null &&
          mock.state.codeExchanges === exchangesAfterReuse,
        "sign-in: expired pending sign-in rejected and cleared"
      );

      // Reauthorization keeps registration and account change updates models.
      const beforeReauth = await readPlanRow(providerId);
      const beforeIdToken = await decryptMaybe(beforeReauth.idToken);
      const beforeRefresh = await decryptMaybe(beforeReauth.refreshToken);
      const reauthStart = await startPlanSignIn(userId, providerId);
      const parsedReauth = new URL(reauthStart.url);
      checks.check(
        parsedReauth.searchParams.get("client_id") === MOCK_ISSUED_CLIENT_ID &&
          parsedReauth.searchParams.get("id_token_hint") === beforeIdToken &&
          !parsedReauth.searchParams.has("agent_name_hint") &&
          parsedReauth.searchParams.get("ext_agent_host_id") === beforeReauth.hostId,
        "reauth: authorize URL reuses issued client ID/host, sends id_token_hint, omits agent_name_hint"
      );
      const regReauth = mock.registerAuthorization(reauthStart.url);
      await completePlanSignIn(userId, providerId, regReauth.makeCallbackUrl());
      const afterReauth = await readPlanRow(providerId);
      checks.check(
        (await decryptMaybe(afterReauth.clientId)) ===
          (await decryptMaybe(beforeReauth.clientId)) &&
          afterReauth.hostId === beforeReauth.hostId &&
          afterReauth.status === "connected" &&
          (await decryptMaybe(afterReauth.refreshToken)) !== beforeRefresh,
        "reauth: client ID/host retained, tokens rotated"
      );

      // Enable a model, then change account and plan models and reauthorize.
      const sol = await enablePlanModel(userId, providerId, "gpt-mock-sol");
      const luna = await enablePlanModel(userId, providerId, "gpt-mock-luna");
      const beforeLuna = await prisma.aIModel.findUniqueOrThrow({
        where: { id: luna.id },
      });
      mock.state.models = [
        {
          slug: "gpt-mock-sol",
          display_name: "Mock Sol Updated",
          visibility: "list",
          context_window: 300000,
          supported_reasoning_levels: [
            { effort: "low", description: "Low" },
            { effort: "high", description: "High" },
          ],
        },
        {
          slug: "gpt-mock-nova",
          display_name: "Mock Nova",
          visibility: "list",
          context_window: 64000,
          supported_reasoning_levels: [
            { effort: "none", description: "Off" },
            { effort: "medium", description: "Medium" },
          ],
        },
      ];
      const changeStart = await startPlanSignIn(userId, providerId);
      const regChange = mock.registerAuthorization(changeStart.url, {
        subject: "mock-subject-00002",
      });
      const changeRes = await completePlanSignIn(
        userId,
        providerId,
        regChange.makeCallbackUrl()
      );
      const afterChangeSol = await prisma.aIModel.findUniqueOrThrow({
        where: { id: sol.id },
      });
      const afterChangeLuna = await prisma.aIModel.findUniqueOrThrow({
        where: { id: luna.id },
      });
      checks.check(
        changeRes.accountChanged === true &&
          afterChangeSol.contextLength === 300000 &&
          afterChangeSol.available === true &&
          afterChangeSol.effortValues.join(",") === "low,high" &&
          afterChangeLuna.available === false &&
          afterChangeLuna.contextLength === beforeLuna.contextLength &&
          afterChangeLuna.defaultEffort === beforeLuna.defaultEffort,
        "reauth: account change updates plan model list and marks removed models unavailable while keeping settings"
      );
      const nova = await enablePlanModel(userId, providerId, "gpt-mock-nova");
      checks.check(
        nova.modelId === "gpt-mock-nova",
        "models: new account model can be enabled"
      );

      // Wrong nonce + registration kept on failure.
      await prisma.aIProvider.delete({ where: { id: providerId } });
      const freshProvider = await createPlanProvider(userId);
      const nonceStart = await startPlanSignIn(userId, freshProvider);
      const regNonce = mock.registerAuthorization(nonceStart.url, {
        nonceOverride: "wrong-nonce-value",
      });
      const exchangesBeforeNonce = mock.state.codeExchanges;
      const revokesBeforeNonce = mock.state.revokeRequests;
      const nonceErr = await expectFailure(() =>
        completePlanSignIn(
          userId,
          freshProvider,
          regNonce.makeCallbackUrl()
        )
      );
      const afterNonce = await readPlanRow(freshProvider);
      checks.check(
        planReason(nonceErr) === "login:id_token" &&
          nonceErr instanceof LoginError &&
          /nonce/i.test(nonceErr.message) &&
          mock.state.codeExchanges === exchangesBeforeNonce + 1 &&
          Boolean(afterNonce.clientId) &&
          !afterNonce.accessToken &&
          afterNonce.status !== "connected",
        "sign-in: wrong nonce fails ID token check, keeps registration, saves no tokens"
      );
      checks.check(
        mock.state.revokeRequests === revokesBeforeNonce + 1,
        "sign-in: tokens of a failed sign-in are revoked"
      );
      await connectPlan(userId, freshProvider);
      checks.check(
        (await readPlanRow(freshProvider)).status === "connected",
        "sign-in: retry after wrong nonce reuses saved registration and connects"
      );

      // Delete this provider and recreate clean connected state for refresh tests.
      await prisma.aIProvider.delete({ where: { id: freshProvider } });
      const mainProvider = await createPlanProvider(userId);
      const duplicateErr = await expectFailure(() => createPlanProvider(userId));
      checks.check(
        Boolean(
          duplicateErr &&
            typeof duplicateErr === "object" &&
            (duplicateErr as { code?: unknown }).code === "P2002"
        ),
        "schema: database enforces at most one ChatGPT plan provider per user"
      );
      await connectPlan(userId, mainProvider);
      const mainModel = await enablePlanModel(userId, mainProvider, "gpt-mock-sol");
      const other = await createOtherProviderModel(userId);

      // ── terminal refresh errors / invalid_client / network keep ───────
      await expireAccessToken(mainProvider);
      const currentRow = await readPlanRow(mainProvider);
      const refreshPlain = await decryptMaybe(currentRow.refreshToken);
      mock.revokeRefreshToken(refreshPlain!);
      const termErr = await expectFailure(() =>
        ensurePlanAccessToken({ userId, providerId: mainProvider })
      );
      const afterTerm = await readPlanRow(mainProvider);
      checks.check(
        planReason(termErr) === "reauthorization_required" &&
          afterTerm.status === "needs_reconnect" &&
          afterTerm.accessToken === null &&
          afterTerm.refreshToken === null &&
          afterTerm.idToken === null &&
          Boolean(afterTerm.clientId) &&
          Boolean(afterTerm.hostId),
        "refresh: terminal refresh error clears tokens, keeps registration, sets needs_reconnect"
      );
      mock.state.refreshOverride = null;
      await startPlanSignIn(userId, mainProvider);
      const reconnecting = await getPlanConnectionStatus(userId, mainProvider);
      checks.check(
        reconnecting.status === "needs_reconnect" &&
          reconnecting.pendingExpiresAt !== null,
        "reconnect: a started sign-in exposes its expiry so the URL can be pasted"
      );
      await connectPlan(userId, mainProvider);

      // Access revoked at OpenAI while the stored token still looks valid.
      const revokedRow = await readPlanRow(mainProvider);
      mock.state.accessTokens.clear();
      mock.revokeRefreshToken((await decryptMaybe(revokedRow.refreshToken))!);
      const refusedErr = await expectFailure(() => listPlanModels(userId, mainProvider));
      const refreshErr = await expectFailure(() => listPlanModels(userId, mainProvider));
      checks.check(
        planReason(refusedErr) === "reauthorization_required" &&
          planReason(refreshErr) === "reauthorization_required" &&
          (await readPlanRow(mainProvider)).status === "needs_reconnect",
        "refresh: access revoked at OpenAI ends in needs_reconnect"
      );
      await connectPlan(userId, mainProvider);

      await expireAccessToken(mainProvider);
      mock.state.refreshOverride = {
        status: 400,
        body: { error: "invalid_client" },
      };
      const keepErr = await expectFailure(() =>
        ensurePlanAccessToken({ userId, providerId: mainProvider })
      );
      const afterKeep = await readPlanRow(mainProvider);
      mock.state.refreshOverride = null;
      checks.check(
        planReason(keepErr) === "temporary" &&
          afterKeep.status === "connected" &&
          Boolean(afterKeep.accessToken) &&
          Boolean(afterKeep.refreshToken),
        "refresh: invalid_client keeps tokens"
      );

      await expireAccessToken(mainProvider);
      const savedAuthBase = process.env.CHATGPT_PLAN_AUTH_BASE_URL;
      process.env.CHATGPT_PLAN_AUTH_BASE_URL = "http://127.0.0.1:1";
      const netErr = await expectFailure(() =>
        ensurePlanAccessToken({ userId, providerId: mainProvider })
      );
      process.env.CHATGPT_PLAN_AUTH_BASE_URL = savedAuthBase;
      const afterNet = await readPlanRow(mainProvider);
      checks.check(
        planReason(netErr) === "temporary" &&
          afterNet.status === "connected" &&
          Boolean(afterNet.refreshToken),
        "refresh: network error keeps tokens"
      );

      // ── concurrent refresh from separate processes ───────────────────
      mock.state.refreshOverride = null;
      mock.state.refreshDelayMs = 400;
      await expireAccessToken(mainProvider);
      const beforeConcurrent = await readPlanRow(mainProvider);
      const beforeRefreshRequests = mock.state.refreshRequests;
      const beforeRefreshSuccesses = mock.state.refreshSuccesses;
      const [childA, childB] = await Promise.all([
        spawnRefreshChild(userId, mainProvider),
        spawnRefreshChild(userId, mainProvider),
      ]);
      mock.state.refreshDelayMs = 0;
      const afterConcurrent = await readPlanRow(mainProvider);
      checks.check(
        childA.ok &&
          childB.ok &&
          mock.state.refreshRequests === beforeRefreshRequests + 1 &&
          mock.state.refreshSuccesses === beforeRefreshSuccesses + 1 &&
          afterConcurrent.refreshToken !== beforeConcurrent.refreshToken &&
          afterConcurrent.accessTokenExpiresAt instanceof Date &&
          afterConcurrent.accessTokenExpiresAt.getTime() > Date.now(),
        "refresh: two concurrent refreshes from separate processes make one refresh request"
      );

      // ── disconnect racing a late refresh write ───────────────────────
      mock.state.refreshDelayMs = 700;
      await expireAccessToken(mainProvider);
      const reqBeforeRace = mock.state.refreshRequests;
      const refreshPromise = ensurePlanAccessToken({
        userId,
        providerId: mainProvider,
      });
      const sawRefresh = await waitUntil(
        () => mock.state.refreshRequests > reqBeforeRace
      );
      const disconnectPromise = disconnectPlan(userId, mainProvider);
      const [refreshOutcome, disconnectOutcome] = await Promise.all([
        refreshPromise.then(
          () => ({ ok: true }),
          (err) => ({ ok: false, err })
        ),
        disconnectPromise,
      ]);
      mock.state.refreshDelayMs = 0;
      const afterRace = await readPlanRow(mainProvider);
      checks.check(
        sawRefresh &&
          afterRace.status === "disconnected" &&
          afterRace.accessToken === null &&
          afterRace.refreshToken === null &&
          afterRace.idToken === null &&
          Boolean(afterRace.clientId) &&
          Boolean(disconnectOutcome),
        "disconnect: racing refresh cannot undo the disconnect",
        `refresh=${"err" in refreshOutcome ? planReason(refreshOutcome.err) : "ok"}`
      );

      // ── disconnect without and with confirmed revocation ─────────────
      await connectPlan(userId, mainProvider);
      await prisma.aITaskSetting.upsert({
        where: { userId_task: { userId, task: "summary" } },
        create: { userId, task: "summary", modelId: mainModel.id },
        update: { modelId: mainModel.id },
      });
      mock.state.revocationShouldFail = true;
      const revokeCallsBefore = mock.state.revokeRequests;
      const disconnectUnconfirmed = await disconnectPlan(userId, mainProvider);
      mock.state.revocationShouldFail = false;
      const afterUnconfirmed = await readPlanRow(mainProvider);
      const keptModel = await prisma.aIModel.findUnique({
        where: { id: mainModel.id },
      });
      const keptTask = await prisma.aITaskSetting.findUnique({
        where: { userId_task: { userId, task: "summary" } },
      });
      checks.check(
        disconnectUnconfirmed.confirmed === false &&
          mock.state.revokeRequests === revokeCallsBefore + 3 &&
          afterUnconfirmed.status === "disconnected" &&
          afterUnconfirmed.accessToken === null &&
          afterUnconfirmed.refreshToken === null &&
          Boolean(afterUnconfirmed.clientId) &&
          Boolean(afterUnconfirmed.hostId) &&
          Boolean(keptModel) &&
          keptTask?.modelId === mainModel.id &&
          /could not be revoked/i.test(disconnectUnconfirmed.message),
        "disconnect: unconfirmed revocation still clears local tokens, keeps registration/models/tasks and warns"
      );
      await connectPlan(userId, mainProvider);
      const revokeCallsBeforeOk = mock.state.revokeRequests;
      const disconnectConfirmed = await disconnectPlan(userId, mainProvider);
      checks.check(
        disconnectConfirmed.confirmed === true &&
          mock.state.revokeRequests === revokeCallsBeforeOk + 1 &&
          (await readPlanRow(mainProvider)).status === "disconnected",
        "disconnect: confirmed revocation clears tokens and reports success"
      );

      // ── second user pauses and resumes automatically ─────────────────
      await connectPlan(userId, mainProvider);
      await expiryCheckSetup(mainProvider);
      const secondUserId = await createUser("plan_test_second");
      const pausedStatus = await getPlanConnectionStatus(userId, mainProvider);
      const mockRequestsBeforePause = mock.state.responseCount;
      const pauseTokenErr = await expectFailure(() =>
        ensurePlanAccessToken({ userId, providerId: mainProvider })
      );
      const pauseListErr = await expectFailure(() =>
        listPlanModels(userId, mainProvider)
      );
      const pauseStartErr = await expectFailure(() =>
        startPlanSignIn(userId, mainProvider)
      );
      const pauseModelErr = await expectFailure(async () => {
        const resolvedPaused = await resolveChatModel(userId, {
          modelId: mainModel.id,
        });
        return generateText({
          model: resolvedPaused!.model,
          instructions: "Test",
          prompt: "pong",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          providerOptions: resolvedPaused!.providerOptions as any,
        });
      });
      checks.check(
        pausedStatus.status === "paused" &&
          planReason(pauseTokenErr) === "multiple_users" &&
          planReason(pauseListErr) === "multiple_users" &&
          planReason(pauseStartErr) === "multiple_users" &&
          planReason(pauseModelErr) === "multiple_users" &&
          mock.state.responseCount === mockRequestsBeforePause,
        "single-user: second user pauses token use, model list, sign-in and model requests"
      );
      await prisma.user.delete({ where: { id: secondUserId } });
      const resumedToken = await ensurePlanAccessToken({
        userId,
        providerId: mainProvider,
      });
      checks.check(
        Boolean(resumedToken) &&
          (await getPlanConnectionStatus(userId, mainProvider)).status === "connected",
        "single-user: removing the second user resumes automatically"
      );

      // ── adapter: content type, parameters, errors, stream failures ───
      const resolved = await resolveChatModel(userId, { modelId: mainModel.id });
      if (!resolved) {
        checks.fail("adapter setup: plan model resolves");
      } else {
        const providerOptions = resolved.providerOptions;
        const callGenerate = (prompt: string, extra?: Record<string, unknown>) =>
          generateText({
            model: resolved.model,
            instructions: "Test",
            prompt,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            providerOptions: providerOptions as any,
            ...extra,
          });

        mock.queueSse(
          buildStreamEvents({ model: "gpt-mock-sol", text: "no content type" }).events,
          { omitContentType: true }
        );
        const noTypeRes = await callGenerate("pong");
        checks.check(
          noTypeRes.text === "no content type",
          "adapter: streamed response without Content-Type is accepted"
        );

        const removedRes = await callGenerate("pong", {
          maxOutputTokens: 256,
          temperature: 0.2,
        });
        const body = mock.state.lastRequestBody ?? {};
        checks.check(
          removedRes.text.length > 0 &&
            !("max_output_tokens" in body) &&
            !("temperature" in body) &&
            body.store === false &&
            body.stream === true &&
            Array.isArray(body.include) &&
            body.include.includes("reasoning.encrypted_content"),
          "adapter: forces store/stream/include and removes unsupported parameters"
        );

        mock.queueHttpError(429, {
          error: {
            code: USAGE_LIMIT_CODE,
            type: "usage_limit",
            message: "usage limit reached",
          },
        });
        const beforeUsage = mock.state.responseCount;
        const usageErr = await expectFailure(() => callGenerate("pong"));
        const planUsage = unwrapPlanError(usageErr);
        checks.check(
          planUsage?.reason === "usage_limit" &&
            planUsage.message.includes(USAGE_URL) &&
            mock.state.responseCount === beforeUsage + 1,
          "usage limit: pre-stream 429 stops without automatic retry and links usage page"
        );
        const retryRes = await callGenerate("pong");
        checks.check(
          retryRes.text === "pong",
          "usage limit: later user-triggered request is allowed to try again"
        );

        mock.queueSse(
          buildStreamEvents({
            model: "gpt-mock-sol",
            text: "partial answer",
            terminal: "failed",
            failure: {
              code: USAGE_LIMIT_CODE,
              message: "mid-stream usage limit",
            },
          }).events
        );
        const beforeMid = mock.state.responseCount;
        const midResult = streamText({
          model: resolved.model,
          instructions: "Test",
          prompt: "pong",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          providerOptions: providerOptions as any,
          onError: () => {},
        });
        const midCollected = await collectStreamError(midResult);
        checks.check(
          unwrapPlanError(midCollected.error)?.reason === "usage_limit" &&
            mock.state.responseCount === beforeMid + 1,
          "usage limit: mid-stream response.failed stops without automatic retry"
        );

        mock.queueSse(
          buildStreamEvents({
            model: "gpt-mock-sol",
            text: "partial cut",
            terminal: "cut",
          }).events
        );
        const cutResult = streamText({
          model: resolved.model,
          instructions: "Test",
          prompt: "pong",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          providerOptions: providerOptions as any,
          onError: () => {},
        });
        const cutCollected = await collectStreamError(cutResult);
        checks.check(
          unwrapPlanError(cutCollected.error)?.reason === "temporary" &&
            cutCollected.finishReason !== "stop",
          "stream cut short: missing response.completed fails as temporary"
        );

        mock.queueSse(
          buildStreamEvents({
            model: "gpt-mock-sol",
            text: "partial incomplete",
            terminal: "incomplete",
            incompleteReason: "max_output_tokens",
          }).events
        );
        const incompleteErr = await expectFailure(() => callGenerate("pong"));
        checks.check(
          planReason(incompleteErr) === "temporary",
          "adapter: response.incomplete fails non-streaming tasks too"
        );

        // ── namespaced tool approval continuation ──────────────────────
        const fakeTools = {
          list_feeds: tool({
            description: "List feeds",
            inputSchema: z.object({}),
            execute: async () => ({ feeds: [{ id: "f1", title: "Feed" }] }),
          }),
          bookmark_articles: tool({
            description: "Bookmark an article",
            inputSchema: z.object({ articleId: z.string() }),
            execute: async () => ({ ok: true }),
          }),
        };
        const approval = async ({
          toolCall,
        }: {
          toolCall: { toolName: string };
        }) =>
          toolCall.toolName === "bookmark_articles"
            ? ("user-approval" as const)
            : ("not-applicable" as const);
        const built1 = buildStreamEvents({
          model: "gpt-mock-sol",
          encryptedContent: "enc_tool_1",
          reasoningText: "List feeds first.",
          toolCall: {
            name: "list_feeds",
            namespace: PLAN_TOOL_NAMESPACE.name,
            callId: "call_list_1",
            args: {},
          },
        });
        mock.state.calls.set("call_list_1", {
          namespace: PLAN_TOOL_NAMESPACE.name,
          encryptedContent: "enc_tool_1",
        });
        const built2 = buildStreamEvents({
          model: "gpt-mock-sol",
          encryptedContent: "enc_tool_2",
          reasoningText: "Now propose bookmark.",
          toolCall: {
            name: "bookmark_articles",
            namespace: PLAN_TOOL_NAMESPACE.name,
            callId: "call_book_1",
            args: { articleId: "a1" },
          },
        });
        mock.state.calls.set("call_book_1", {
          namespace: PLAN_TOOL_NAMESPACE.name,
          encryptedContent: "enc_tool_2",
        });
        mock.queueSse(built1.events);
        mock.queueSse(built2.events);
        const beforeTool = mock.state.responseCount;
        const toolResult = streamText({
          model: resolved.model,
          instructions: "Use tools.",
          prompt: "Call the tools",
          tools: fakeTools,
          toolApproval: approval,
          stopWhen: isStepCount(5),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          providerOptions: providerOptions as any,
          onError: () => {},
        });
        const firstToolTurn = await collectStream(toolResult);
        const firstBody = mock.state.responseRequests[mock.state.responseRequests.length - 2];
        const secondBody = mock.state.responseRequests[mock.state.responseRequests.length - 1];
        checks.check(
          firstToolTurn.error === null &&
            firstToolTurn.stoppedBy === "approval" &&
            firstToolTurn.parts.some(
              (p) => p.type === "tool-call" && p.toolName === "bookmark_articles"
            ) &&
            mock.state.responseCount === beforeTool + 2 &&
            Array.isArray(firstBody?.tools) &&
            (firstBody.tools as Array<Record<string, unknown>>).every(
              (t) => t.type === "namespace" && t.name === PLAN_TOOL_NAMESPACE.name
            ) &&
            Array.isArray(secondBody?.input) &&
            (secondBody.input as Array<Record<string, unknown>>).some(
              (i) => i.type === "function_call_output" && i.call_id === "call_list_1"
            ) &&
            (secondBody.input as Array<Record<string, unknown>>).some(
              (i) => i.type === "reasoning" && typeof i.encrypted_content === "string"
            ),
          "tools: grouped in namespace, auto read continuation replays namespace and encrypted reasoning"
        );
        const bookmarkCall = firstToolTurn.parts.find(
          (p) => p.type === "tool-call" && p.toolName === "bookmark_articles"
        );
        if (bookmarkCall && bookmarkCall.type === "tool-call") {
          const continuationParts = JSON.parse(
            JSON.stringify(firstToolTurn.parts)
          ) as StoredMessagePart[];
          continuationParts.push({
            type: "tool-result",
            toolCallId: bookmarkCall.toolCallId,
            toolName: bookmarkCall.toolName,
            output: { ok: true },
            stepIndex: bookmarkCall.stepIndex,
          });
          const continuation = buildContinuationAssistantMessages(continuationParts);
          mock.queueSse(
            buildStreamEvents({
              model: "gpt-mock-sol",
              encryptedContent: "enc_tool_3",
              reasoningText: "Answering now.",
              text: "Done after approval.",
            }).events
          );
          const beforeContinue = mock.state.responseCount;
          const contResult = streamText({
            model: resolved.model,
            instructions: "Use tools.",
            messages: [{ role: "user", content: "Call the tools" }, ...continuation],
            tools: fakeTools,
            toolApproval: approval,
            stopWhen: isStepCount(5),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            providerOptions: providerOptions as any,
            onError: () => {},
          });
          const contCollected = await collectStream(contResult);
          const contBody = mock.state.lastRequestBody ?? {};
          const contInput = Array.isArray(contBody.input)
            ? (contBody.input as Array<Record<string, unknown>>)
            : [];
          checks.check(
            contCollected.error === null &&
              contCollected.text.includes("Done after approval") &&
              mock.state.responseCount === beforeContinue + 1 &&
              contInput.some(
                (i) =>
                  i.type === "function_call" &&
                  i.call_id === "call_book_1" &&
                  i.namespace === PLAN_TOOL_NAMESPACE.name
              ) &&
              contInput.some(
                (i) =>
                  i.type === "reasoning" && i.encrypted_content === "enc_tool_2"
              ),
            "tools: approval continuation replays namespaced call and matching encrypted reasoning"
          );
        } else {
          checks.fail("tools: bookmark tool call persisted for continuation");
        }

        const toolCtx = createToolContext({
          userId,
          conversationId: "conv-check",
          assistantMessageId: "msg-check",
          compactionThreshold: 10000,
          stepBudget: createStepToolBudget(10000),
          allowedToolNames: new Set(["list_feeds"]),
        });
        const namespaced = buildToolSet(toolCtx, {
          allowedNames: new Set(["list_feeds"]),
          namespace: PLAN_TOOL_NAMESPACE,
        });
        const listFeedsTool = namespaced.list_feeds as unknown as {
          providerOptions?: { openai?: { namespace?: { name?: string } } };
        };
        checks.check(
          listFeedsTool?.providerOptions?.openai?.namespace?.name ===
            PLAN_TOOL_NAMESPACE.name,
          "tools: buildToolSet applies the plan namespace only when requested"
        );
      }

      // ── cross-provider history metadata not replayed to plan ─────────
      {
        const messages = buildConversationMessages({
          contextItems: [],
          history: [
            { role: "user", parts: [{ type: "text", text: "Earlier question" }] },
            {
              role: "assistant",
              parts: [
                {
                  type: "reasoning",
                  text: "secret thinking",
                  providerMetadata: {
                    openai: { reasoningEncryptedContent: "enc_secret" },
                  },
                },
                {
                  type: "tool-call",
                  toolCallId: "call_old",
                  toolName: "list_feeds",
                  input: {},
                  providerMetadata: { openai: { itemId: "fc_secret", namespace: "x" } },
                },
                {
                  type: "tool-result",
                  toolCallId: "call_old",
                  toolName: "list_feeds",
                  output: { feeds: [] },
                },
                { type: "text", text: "Earlier answer" },
              ],
            },
          ],
          contextLength: 128000,
          maxOutput: 8192,
          providerKind: "chatgpt-plan",
          effort: "low",
          instructions: "Test",
          supportsTools: true,
        });
        const serialized = JSON.stringify(messages.messages);
        checks.check(
          !serialized.includes("enc_secret") &&
            !serialized.includes("fc_secret") &&
            !serialized.includes("reasoningEncryptedContent") &&
            serialized.includes("[Tool call: list_feeds"),
          "history: plan requests flatten earlier tool turns and never replay other providers' metadata"
        );
      }

      // ── no fallback to another provider ──────────────────────────────
      {
        await prisma.aITaskSetting.upsert({
          where: { userId_task: { userId, task: "chat" } },
          create: { userId, task: "chat", modelId: other.modelId },
          update: { modelId: other.modelId },
        });
        await prisma.aITaskSetting.upsert({
          where: { userId_task: { userId, task: "summary" } },
          create: { userId, task: "summary", modelId: mainModel.id },
          update: { modelId: mainModel.id },
        });
        await prisma.aIModel.update({
          where: { id: mainModel.id },
          data: { available: false },
        });
        const unavailableErr = await expectFailure(() =>
          resolveChatModelWithPrecedence(userId, {
            lastReply: { modelId: mainModel.id },
            agentDefault: { modelId: mainModel.id },
          })
        );
        checks.check(
          planReason(unavailableErr) === "model_unavailable",
          "fallback: unavailable plan model stops instead of switching to another provider"
        );
        const compactionErr = await expectFailure(() =>
          runCompaction({
            userId,
            conversationId: "compaction-test-conversation",
            selectedModelId: other.modelId,
            selectedContextLength: 128000,
            lastReplyModelId: mainModel.id,
            previousSummary: null,
            messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
            signal: new AbortController().signal,
          })
        );
        checks.check(
          compactionErr !== null &&
            planReason(compactionErr) !== "model_unavailable",
          "compaction: an unusable previous plan model does not block the model the user selected"
        );

        // Explicitly deleted model keeps existing fallback behaviour.
        await prisma.aIModel.delete({ where: { id: mainModel.id } });
        const deletedResolved = await resolveChatModelWithPrecedence(userId, {
          lastReply: { modelId: mainModel.id },
          agentDefault: { modelId: mainModel.id },
        });
        checks.check(
          deletedResolved?.record.id === other.modelId,
          "fallback: explicitly deleted plan model still falls back as before"
        );
        const recreatedPlanModel = await enablePlanModel(userId, mainProvider, "gpt-mock-sol");
        await prisma.aIModel.update({
          where: { id: recreatedPlanModel.id },
          data: { available: true },
        });
        mainModel.id = recreatedPlanModel.id;

        // Summary task uses plan model; second user pauses -> runTask stops.
        await prisma.aITaskSetting.upsert({
          where: { userId_task: { userId, task: "summary" } },
          create: { userId, task: "summary", modelId: mainModel.id },
          update: { modelId: mainModel.id },
        });
        const tempSecond = await createUser("plan_test_second2");
        const beforePausedTask = mock.state.responseCount;
        const taskErr = await expectFailure(() =>
          runTask(userId, "summary", {
            instructions: "Summarize",
            prompt: "hi",
            maxOutputTokens: 100,
          })
        );
        await prisma.user.delete({ where: { id: tempSecond } });
        checks.check(
          planReason(taskErr) === "multiple_users" &&
            mock.state.responseCount === beforePausedTask,
          "fallback: summary task on a paused plan model stops with the reason"
        );
      }

      // ── scheduled briefing skipped, manual briefing stops ────────────
      {
        const feed = await prisma.feed.create({
          data: {
            userId,
            title: "Plan Test Feed",
            url: "https://example.test/plan-feed.xml",
            isSystem: false,
          },
          select: { id: true },
        });
        const now = Date.now();
        await prisma.article.createMany({
          data: Array.from({ length: 55 }, (_, i) => ({
            feedId: feed.id,
            title: `Topic${i}alpha${i * 3} beta${i * 7}`,
            url: `https://example.test/plan-feed/${i + 1}`,
            guid: `plan-guid-${i + 1}`,
            summary: `Brief${i}gamma${i * 11} delta${i * 13}`,
            publishedAt: new Date(now - 60_000 - i * 1000),
          })),
        });
        await prisma.aITaskSetting.upsert({
          where: { userId_task: { userId, task: "summary" } },
          create: { userId, task: "summary", modelId: mainModel.id },
          update: { modelId: mainModel.id },
        });
        await prisma.aITaskSetting.upsert({
          where: { userId_task: { userId, task: "briefing" } },
          create: { userId, task: "briefing", modelId: mainModel.id },
          update: { modelId: mainModel.id },
        });
        checks.check(
          (await isScheduledBriefingPlanBlocked(userId)) &&
            (await isTaskUsingPlanModel(userId, "summary")) &&
            (await isTaskUsingPlanModel(userId, "briefing")),
          "briefing: summary/briefing plan tasks detected"
        );
        const beforeScheduled = mock.state.responseCount;
        const scheduled = await generateAndStoreDigest({
          userId,
          hours: 24,
          source: "scheduled",
          trigger: "scheduled",
          language: "en",
        });
        checks.check(
          !scheduled.ok &&
            scheduled.reason === "plan-skipped" &&
            mock.state.responseCount === beforeScheduled &&
            (await prisma.digest.count({ where: { userId } })) === 0,
          "briefing: scheduled generation skipped with no model request"
        );
        const tgScheduled = await buildAndSendDigest({
          userId,
          chatId: "1",
          language: "en",
          trigger: "scheduled",
        });
        checks.check(
          tgScheduled === "plan-skipped" &&
            mock.state.responseCount === beforeScheduled,
          "briefing: scheduled Telegram generating path skipped too"
        );

        mock.queueHttpError(429, {
          error: {
            code: USAGE_LIMIT_CODE,
            type: "usage_limit",
            message: "limit during scoring",
          },
        });
        const beforeScore = mock.state.responseCount;
        const scoreErr = await expectFailure(() =>
          generateAndStoreDigest({
            userId,
            hours: 24,
            source: "web",
            trigger: "manual",
            language: "en",
          })
        );
        checks.check(
          planReason(scoreErr) === "usage_limit" &&
            mock.state.responseCount === beforeScore + 1 &&
            (await prisma.digest.count({ where: { userId } })) === 0,
          "briefing: manual scoring plan error stops subsequent batches immediately"
        );

        mock.queueSse(
          buildStreamEvents({ model: "gpt-mock-sol", text: "not json" }).events
        );
        mock.queueSse(
          buildStreamEvents({ model: "gpt-mock-sol", text: "not json" }).events
        );
        mock.queueHttpError(429, {
          error: {
            code: USAGE_LIMIT_CODE,
            type: "usage_limit",
            message: "limit during writing",
          },
        });
        const beforeWrite = mock.state.responseCount;
        const writeErr = await expectFailure(() =>
          generateAndStoreDigest({
            userId,
            hours: 24,
            source: "web",
            trigger: "manual",
            language: "en",
          })
        );
        checks.check(
          planReason(writeErr) === "usage_limit" &&
            mock.state.responseCount === beforeWrite + 3 &&
            (await prisma.digest.count({ where: { userId } })) === 0,
          "briefing: manual writing plan error stops subsequent batches immediately"
        );
      }

      await runBriefingScenarios({
        checks,
        mock,
        userId,
        providerId: mainProvider,
        planModelRowId: mainModel.id,
        planModelId: mainModel.modelId,
        otherProviderId: other.providerId,
        otherModelRowId: other.modelId,
        spawnChild: spawnBriefingChild,
      });
    }
  } catch (err) {
    checks.fail(
      "test run completed without unexpected error",
      err instanceof Error ? err.message : String(err)
    );
  } finally {
    activeMock = null;
    await mock.close().catch(() => {});
    await cleanupDatabase().catch(() => {});
  }
  return checks.summary("chatgpt-plan mock test");
}

async function expiryCheckSetup(providerId: string): Promise<void> {
  await prisma.chatGPTPlanConnection.update({
    where: { providerId },
    data: { accessTokenExpiresAt: new Date(Date.now() + 3600_000) },
  });
}

// Only run main when not in child mode.
if (childIndex === -1 && briefingChildIndex === -1) {
  runMain()
    .then((ok) => process.exit(ok ? 0 : 1))
    .catch((err) => {
      console.error("Fatal test error:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
