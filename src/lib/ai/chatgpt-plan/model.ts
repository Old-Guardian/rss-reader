import { createOpenAI } from "@ai-sdk/openai";
import {
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import type { StoredProviderMetadata } from "@/lib/ai/conversation/budget";
import {
  PLAN_TOOL_NAMESPACE,
  resolvePlanEndpoints,
  type PlanEndpoints,
} from "./config";
import { PlanError, planErrorFromApi, toPlanError, unwrapPlanError } from "./errors";
import { assertPlanApiUrl } from "./service";
import { ensurePlanAccessToken, expirePlanAccessToken } from "./store";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function mergeMetadata(
  existing: StoredProviderMetadata | undefined,
  incoming: unknown
): StoredProviderMetadata | undefined {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    return existing;
  }
  let sanitized: StoredProviderMetadata | null = null;
  try {
    sanitized = JSON.parse(JSON.stringify(incoming)) as StoredProviderMetadata;
  } catch {
    return existing;
  }
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return existing;
  }
  const merged: StoredProviderMetadata = existing ? { ...existing } : {};
  for (const [providerKey, val] of Object.entries(sanitized)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      merged[providerKey] = {
        ...(merged[providerKey] ?? {}),
        ...(val as Record<string, unknown>),
      };
    }
  }
  return Object.keys(merged).length > 0 ? merged : existing;
}

const ALLOWED_BODY_KEYS = [
  "model",
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "reasoning",
  "include",
  "parallel_tool_calls",
  "text",
] as const;

function normalizeTools(rawTools: unknown): unknown[] | undefined {
  if (rawTools === undefined) return undefined;
  if (!Array.isArray(rawTools)) {
    throw new PlanError("unsupported", {
      message: "The ChatGPT plan connection does not support this tool configuration.",
    });
  }
  const namespaceTools: JsonRecord[] = [];
  const topLevelFunctions: JsonRecord[] = [];
  for (const tool of rawTools) {
    if (!isRecord(tool)) {
      throw new PlanError("unsupported");
    }
    if (tool.type === "function") {
      topLevelFunctions.push(tool);
      continue;
    }
    if (tool.type !== "namespace") {
      throw new PlanError("unsupported");
    }
    if (
      typeof tool.name !== "string" ||
      !tool.name ||
      typeof tool.description !== "string" ||
      !tool.description ||
      !Array.isArray(tool.tools) ||
      tool.tools.length === 0
    ) {
      throw new PlanError("unsupported");
    }
    const inner = tool.tools.map((entry) => {
      if (!isRecord(entry) || entry.type !== "function") {
        throw new PlanError("unsupported");
      }
      if (entry.namespace !== undefined) {
        throw new PlanError("unsupported");
      }
      return entry;
    });
    namespaceTools.push({ ...tool, tools: inner });
  }
  if (topLevelFunctions.length > 0) {
    const existing = namespaceTools.find(
      (t) => t.name === PLAN_TOOL_NAMESPACE.name
    );
    if (existing && Array.isArray(existing.tools)) {
      existing.tools = [...existing.tools, ...topLevelFunctions];
    } else {
      namespaceTools.push({
        type: "namespace",
        name: PLAN_TOOL_NAMESPACE.name,
        description: PLAN_TOOL_NAMESPACE.description,
        tools: topLevelFunctions,
      });
    }
  }
  return namespaceTools;
}

export function sanitizePlanRequestBody(raw: unknown): JsonRecord {
  if (!isRecord(raw)) {
    throw new PlanError("unsupported");
  }
  const body: JsonRecord = {};
  for (const key of ALLOWED_BODY_KEYS) {
    if (raw[key] !== undefined) body[key] = raw[key];
  }
  if (typeof body.model !== "string" || !body.model) {
    throw new PlanError("unsupported");
  }
  if (!Array.isArray(body.input)) {
    throw new PlanError("unsupported");
  }
  for (const item of body.input) {
    if (isRecord(item) && item.role === "system") {
      throw new PlanError("unsupported", {
        message:
          "The ChatGPT plan connection requires developer instructions instead of system messages.",
      });
    }
  }
  const tools = normalizeTools(body.tools);
  if (tools !== undefined) {
    if (tools.length === 0) delete body.tools;
    else body.tools = tools;
  }
  const include = Array.isArray(body.include)
    ? body.include.filter((v): v is string => typeof v === "string")
    : [];
  if (!include.includes("reasoning.encrypted_content")) {
    include.push("reasoning.encrypted_content");
  }
  body.include = include;
  body.store = false;
  body.stream = true;
  return body;
}

function parseJsonText(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function wrapSseBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let lineBuffer = "";
  let sawTerminal = false;
  const decoderStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      lineBuffer += text;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) inspectLine(line);
      controller.enqueue(chunk);
    },
    flush(controller) {
      lineBuffer += decoder.decode();
      if (lineBuffer) inspectLine(lineBuffer);
      if (!sawTerminal && !signal?.aborted) {
        controller.error(
          new PlanError(
            "temporary",
            "The ChatGPT plan response ended before completion. Try again."
          )
        );
      }
    },
  });

  function inspectLine(line: string): void {
    if (sawTerminal || !line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let event: unknown;
    try {
      event = JSON.parse(payload) as unknown;
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    if (
      event.type === "response.completed" ||
      event.type === "response.incomplete" ||
      event.type === "response.failed" ||
      event.type === "error"
    ) {
      sawTerminal = true;
    }
  }

  return body.pipeThrough(decoderStream);
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

type StreamPartRecord = JsonRecord;

interface DoStreamLike {
  stream: ReadableStream<unknown>;
  request?: unknown;
  response?: {
    id?: string;
    timestamp?: Date;
    modelId?: string;
    [key: string]: unknown;
  };
  warnings?: unknown[];
}

type GenerateResult = Awaited<
  ReturnType<NonNullable<LanguageModelMiddleware["wrapGenerate"]>>
>;

async function collectStreamToGenerate(
  streamResult: DoStreamLike
): Promise<GenerateResult> {
  const reader = streamResult.stream.getReader();
  const content: JsonRecord[] = [];
  const openBlocks = new Map<
    string,
    { kind: "text" | "reasoning"; part: JsonRecord }
  >();
  let warnings: unknown[] = [];
  let finish:
    | {
        usage: unknown;
        finishReason: { unified?: string; raw?: string };
        providerMetadata?: unknown;
      }
    | undefined;
  let responseMeta:
    | { id?: string; timestamp?: Date; modelId?: string }
    | undefined;
  let streamError: unknown = null;
  let abortedError: Error | null = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value as StreamPartRecord;
      const type = part.type;
      if (type === "stream-start") {
        warnings = Array.isArray(part.warnings) ? part.warnings : [];
      } else if (type === "response-metadata") {
        responseMeta = {
          id: typeof part.id === "string" ? part.id : undefined,
          timestamp: part.timestamp instanceof Date ? part.timestamp : undefined,
          modelId: typeof part.modelId === "string" ? part.modelId : undefined,
        };
      } else if (type === "text-start") {
        const partObj: JsonRecord = {
          type: "text",
          text: "",
          ...(part.providerMetadata
            ? {
                providerMetadata: mergeMetadata(
                  undefined,
                  part.providerMetadata
                ),
              }
            : {}),
        };
        content.push(partObj);
        const id = typeof part.id === "string" ? part.id : "";
        openBlocks.set(`text:${id}`, { kind: "text", part: partObj });
      } else if (type === "text-delta") {
        const id = typeof part.id === "string" ? part.id : "";
        let block = openBlocks.get(`text:${id}`);
        if (!block) {
          const partObj: JsonRecord = { type: "text", text: "" };
          content.push(partObj);
          block = { kind: "text", part: partObj };
          openBlocks.set(`text:${id}`, block);
        }
        block.part.text = `${String(block.part.text ?? "")}${String(part.delta ?? "")}`;
        const merged = mergeMetadata(
          block.part.providerMetadata as StoredProviderMetadata | undefined,
          part.providerMetadata
        );
        if (merged) block.part.providerMetadata = merged;
      } else if (type === "text-end") {
        const id = typeof part.id === "string" ? part.id : "";
        const block = openBlocks.get(`text:${id}`);
        if (block) {
          const merged = mergeMetadata(
            block.part.providerMetadata as StoredProviderMetadata | undefined,
            part.providerMetadata
          );
          if (merged) block.part.providerMetadata = merged;
        }
      } else if (type === "reasoning-start") {
        const partObj: JsonRecord = {
          type: "reasoning",
          text: "",
          ...(part.providerMetadata
            ? {
                providerMetadata: mergeMetadata(
                  undefined,
                  part.providerMetadata
                ),
              }
            : {}),
        };
        content.push(partObj);
        const id = typeof part.id === "string" ? part.id : "";
        openBlocks.set(`reasoning:${id}`, {
          kind: "reasoning",
          part: partObj,
        });
      } else if (type === "reasoning-delta") {
        const id = typeof part.id === "string" ? part.id : "";
        let block = openBlocks.get(`reasoning:${id}`);
        if (!block) {
          const partObj: JsonRecord = { type: "reasoning", text: "" };
          content.push(partObj);
          block = { kind: "reasoning", part: partObj };
          openBlocks.set(`reasoning:${id}`, block);
        }
        block.part.text = `${String(block.part.text ?? "")}${String(part.delta ?? "")}`;
        const merged = mergeMetadata(
          block.part.providerMetadata as StoredProviderMetadata | undefined,
          part.providerMetadata
        );
        if (merged) block.part.providerMetadata = merged;
      } else if (type === "reasoning-end") {
        const id = typeof part.id === "string" ? part.id : "";
        const block = openBlocks.get(`reasoning:${id}`);
        if (block) {
          const merged = mergeMetadata(
            block.part.providerMetadata as StoredProviderMetadata | undefined,
            part.providerMetadata
          );
          if (merged) block.part.providerMetadata = merged;
        }
      } else if (type === "tool-call") {
        const providerMetadata = mergeMetadata(
          undefined,
          part.providerMetadata
        );
        content.push({
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: part.input,
          ...(part.providerExecuted !== undefined
            ? { providerExecuted: part.providerExecuted }
            : {}),
          ...(part.dynamic !== undefined ? { dynamic: part.dynamic } : {}),
          ...(providerMetadata ? { providerMetadata } : {}),
        });
      } else if (type === "error") {
        if (streamError === null) {
          streamError = isAbortLike(part.error)
            ? part.error
            : toPlanError(part.error);
        }
      } else if (type === "abort") {
        abortedError = new Error("Aborted");
        abortedError.name = "AbortError";
      } else if (type === "finish") {
        finish = {
          usage: part.usage,
          finishReason: isRecord(part.finishReason)
            ? (part.finishReason as { unified?: string; raw?: string })
            : { unified: "unknown" },
          providerMetadata: part.providerMetadata,
        };
      }
    }
  } catch (error) {
    if (isAbortLike(error)) {
      abortedError =
        abortedError ??
        (error instanceof Error ? error : new Error("Aborted"));
    } else {
      streamError =
        streamError ??
        unwrapPlanError(error) ??
        (error instanceof Error && !isAbortLike(error)
          ? new PlanError("temporary", { cause: error })
          : toPlanError(error));
    }
  } finally {
    reader.releaseLock();
  }

  if (abortedError) throw abortedError;
  if (streamError) {
    const planErr = unwrapPlanError(streamError);
    if (planErr) throw planErr;
    if (streamError instanceof Error) throw streamError;
    throw toPlanError(streamError);
  }
  if (!finish) {
    throw new PlanError(
      "temporary",
      "The ChatGPT plan response ended before completion. Try again."
    );
  }
  const unified = finish.finishReason.unified;
  if (unified !== "stop" && unified !== "tool-calls") {
    throw new PlanError(
      "temporary",
      "The ChatGPT plan response did not complete. Try again."
    );
  }

  const cleaned = content.filter((part) => {
    if (part.type === "text") {
      return (
        (typeof part.text === "string" && part.text.length > 0) ||
        Boolean(part.providerMetadata)
      );
    }
    if (part.type === "reasoning") {
      return (
        (typeof part.text === "string" && part.text.length > 0) ||
        Boolean(part.providerMetadata)
      );
    }
    return true;
  });

  return {
    content: cleaned,
    finishReason: finish.finishReason,
    usage: finish.usage,
    providerMetadata: finish.providerMetadata,
    warnings,
    request: streamResult.request ?? {},
    response: {
      ...(streamResult.response ?? {}),
      ...(responseMeta?.id ? { id: responseMeta.id } : {}),
      ...(responseMeta?.timestamp
        ? { timestamp: responseMeta.timestamp }
        : {}),
      ...(responseMeta?.modelId ? { modelId: responseMeta.modelId } : {}),
    },
  } as unknown as GenerateResult;
}

function createPlanFetch(opts: {
  userId: string;
  providerId: string;
  endpoints: PlanEndpoints;
}): typeof fetch {
  const planFetch: typeof fetch = async (input, init) => {
    const rawUrl = getRequestUrl(input);
    const url = assertPlanApiUrl(opts.endpoints, rawUrl, "responses");
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "POST") {
      throw new PlanError("unsupported");
    }
    if (typeof init?.body !== "string") {
      throw new PlanError("unsupported");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(init.body) as unknown;
    } catch {
      throw new PlanError("unsupported");
    }
    const body = sanitizePlanRequestBody(parsed);
    const token = await ensurePlanAccessToken({
      userId: opts.userId,
      providerId: opts.providerId,
    });

    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("Content-Type", "application/json");
    headers.delete("api-key");
    headers.delete("x-api-key");

    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: init?.signal ?? undefined,
        redirect: "error",
      });
    } catch (error) {
      if (init?.signal?.aborted || isAbortLike(error)) throw error;
      throw new PlanError("temporary", { cause: error });
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const planErr = planErrorFromApi(response.status, parseJsonText(text));
      console.warn(
        `[ChatGPTPlan] Request refused: status=${response.status} code=${planErr.code ?? "none"} param=${planErr.param ?? "none"}`
      );
      if (response.status === 401) {
        await expirePlanAccessToken(opts.providerId, token).catch(() => {});
      }
      throw planErr;
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("json")) {
      const text = await response.text().catch(() => "");
      throw planErrorFromApi(response.status, parseJsonText(text));
    }
    if (!response.body) {
      throw new PlanError(
        "temporary",
        "The ChatGPT plan response ended before completion. Try again."
      );
    }

    const wrappedBody = wrapSseBody(response.body, init?.signal ?? undefined);
    return new Response(wrappedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  return planFetch;
}

export function createPlanLanguageModel(opts: {
  userId: string;
  providerId: string;
  modelId: string;
}): LanguageModel {
  const endpoints = resolvePlanEndpoints();
  const planFetch = createPlanFetch({
    userId: opts.userId,
    providerId: opts.providerId,
    endpoints,
  });
  const provider = createOpenAI({
    name: "openai",
    apiKey: "chatgpt-plan-oauth",
    baseURL: endpoints.apiBase,
    fetch: planFetch,
  });
  const baseModel = provider.responses(opts.modelId);

  return wrapLanguageModel({
    model: baseModel,
    middleware: {
      wrapGenerate: async ({ doStream }) => {
        const streamResult = await doStream();
        return collectStreamToGenerate(streamResult as unknown as DoStreamLike);
      },
      wrapStream: async ({ doStream }) => {
        const streamResult = await doStream();
        let sawFinish = false;
        let sawError = false;
        const checked = streamResult.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              const p = part as StreamPartRecord;
              if (p.type === "error") {
                sawError = true;
                if (isAbortLike(p.error)) {
                  controller.enqueue(part);
                  return;
                }
                controller.enqueue({
                  ...p,
                  type: "error",
                  error: toPlanError(p.error),
                });
                return;
              }
              if (p.type === "finish") {
                sawFinish = true;
                const finishReason = isRecord(p.finishReason)
                  ? (p.finishReason as { unified?: string; raw?: string })
                  : { unified: "unknown" };
                const unified = finishReason.unified;
                if (unified === "error") {
                  if (!sawError) {
                    controller.enqueue({
                      type: "error",
                      error: new PlanError(
                        "temporary",
                        "The ChatGPT plan response failed before completion. Try again."
                      ),
                    });
                  }
                  controller.enqueue(part);
                  return;
                }
                if (unified !== "stop" && unified !== "tool-calls") {
                  controller.enqueue({
                    type: "error",
                    error: new PlanError(
                      "temporary",
                      "The ChatGPT plan response did not complete. Try again."
                    ),
                  });
                  controller.enqueue(part);
                  return;
                }
                controller.enqueue(part);
                return;
              }
              controller.enqueue(part);
            },
            flush(controller) {
              if (!sawFinish && !sawError) {
                controller.error(
                  new PlanError(
                    "temporary",
                    "The ChatGPT plan response ended before completion. Try again."
                  )
                );
              }
            },
          })
        );
        return { ...streamResult, stream: checked };
      },
    },
  });
}
