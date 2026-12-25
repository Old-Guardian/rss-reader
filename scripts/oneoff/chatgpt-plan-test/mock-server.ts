import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { FULL_SCOPE, RESOURCE } from "@/lib/ai/chatgpt-plan/config";

export const MOCK_ISSUED_CLIENT_ID = "oaiapp_mock_issued_client";
const DEFAULT_SUBJECT = "mock-subject-00001";
const MOCK_SCOPE = FULL_SCOPE;
const FORBIDDEN_RESPONSE_KEYS = [
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
  "previous_response_id",
];
const ALLOWED_RESPONSE_KEYS = [
  "model",
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "reasoning",
  "include",
  "parallel_tool_calls",
  "text",
  "stream",
  "store",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomToken(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(24).toString("base64url")}`;
}

export interface BuiltStream {
  events: Record<string, unknown>[];
  reasoningId: string;
  encryptedContent: string;
  callId?: string;
}

export function buildStreamEvents(spec: {
  model: string;
  id?: string;
  reasoningId?: string;
  reasoningText?: string;
  text?: string;
  toolCall?: {
    name: string;
    namespace: string;
    callId: string;
    args: unknown;
  };
  reasoningTokens?: number;
  visibleTokens?: number;
  inputTokens?: number;
  terminal?: "completed" | "incomplete" | "failed" | "error" | "cut";
  incompleteReason?: string;
  failure?: {
    status?: number;
    code?: string;
    message?: string;
    param?: string;
  };
  encryptedContent?: string;
}): BuiltStream {
  const id = spec.id ?? `resp_${crypto.randomUUID()}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const reasoningId = spec.reasoningId ?? `rs_${crypto.randomUUID()}`;
  const encryptedContent =
    spec.encryptedContent ??
    `enc_${crypto.randomBytes(18).toString("base64url")}`;
  const reasoningText = spec.reasoningText ?? "Mock reasoning summary.";
  const reasoningTokens = spec.reasoningTokens ?? 48;
  const visibleTokens =
    spec.visibleTokens ??
    Math.max(1, Math.ceil((spec.text ?? "tool call").length / 4));
  const inputTokens = spec.inputTokens ?? 64;
  const outputTokens = reasoningTokens + visibleTokens;
  const usage = {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: reasoningTokens },
    total_tokens: inputTokens + outputTokens,
  };
  const events: Record<string, unknown>[] = [
    {
      type: "response.created",
      response: { id, created_at: createdAt, model: spec.model },
    },
    {
      type: "response.in_progress",
      response: { id, created_at: createdAt, model: spec.model },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "reasoning", id: reasoningId, summary: [] },
    },
    {
      type: "response.reasoning_summary_part.added",
      item_id: reasoningId,
      output_index: 0,
      summary_index: 0,
    },
    {
      type: "response.reasoning_summary_text.delta",
      item_id: reasoningId,
      output_index: 0,
      summary_index: 0,
      delta: reasoningText,
    },
    {
      type: "response.reasoning_summary_part.done",
      item_id: reasoningId,
      output_index: 0,
      summary_index: 0,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "reasoning",
        id: reasoningId,
        encrypted_content: encryptedContent,
        summary: [{ type: "summary_text", text: reasoningText }],
      },
    },
  ];
  let nextIndex = 1;
  if (spec.toolCall) {
    const fcId = `fc_${crypto.randomUUID()}`;
    const args = JSON.stringify(spec.toolCall.args);
    events.push(
      {
        type: "response.output_item.added",
        output_index: nextIndex,
        item: {
          type: "function_call",
          id: fcId,
          call_id: spec.toolCall.callId,
          name: spec.toolCall.name,
          arguments: "",
          status: "in_progress",
          namespace: spec.toolCall.namespace,
        },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: fcId,
        output_index: nextIndex,
        delta: args,
      },
      {
        type: "response.output_item.done",
        output_index: nextIndex,
        item: {
          type: "function_call",
          id: fcId,
          call_id: spec.toolCall.callId,
          name: spec.toolCall.name,
          arguments: args,
          status: "completed",
          namespace: spec.toolCall.namespace,
        },
      }
    );
    nextIndex += 1;
  } else if (spec.text !== undefined) {
    const msgId = `msg_${crypto.randomUUID()}`;
    const text = spec.text;
    events.push({
      type: "response.output_item.added",
      output_index: nextIndex,
      item: { type: "message", id: msgId },
    });
    events.push({
      type: "response.output_text.delta",
      item_id: msgId,
      output_index: nextIndex,
      delta: text,
    });
    events.push({
      type: "response.output_item.done",
      output_index: nextIndex,
      item: {
        type: "message",
        id: msgId,
        content: [{ type: "output_text", text, annotations: [] }],
      },
    });
  }

  const terminal = spec.terminal ?? "completed";
  if (terminal === "completed") {
    events.push({
      type: "response.completed",
      response: {
        id,
        object: "response",
        created_at: createdAt,
        status: "completed",
        model: spec.model,
        output: [],
        usage,
      },
    });
  } else if (terminal === "incomplete") {
    events.push({
      type: "response.incomplete",
      response: {
        id,
        object: "response",
        created_at: createdAt,
        status: "incomplete",
        model: spec.model,
        incomplete_details: {
          reason: spec.incompleteReason ?? "max_output_tokens",
        },
        output: [],
        usage,
      },
    });
  } else if (terminal === "failed") {
    events.push({
      type: "response.failed",
      sequence_number: 10,
      response: {
        id,
        object: "response",
        created_at: createdAt,
        status: "failed",
        model: spec.model,
        error: {
          code: spec.failure?.code ?? "server_error",
          message: spec.failure?.message ?? "mock failure",
        },
        output: [],
        usage,
      },
    });
  } else if (terminal === "error") {
    events.push({
      type: "error",
      sequence_number: 10,
      code: spec.failure?.code ?? "server_error",
      message: spec.failure?.message ?? "mock stream error",
      param: spec.failure?.param ?? null,
    });
  }
  return { events, reasoningId, encryptedContent, callId: spec.toolCall?.callId };
}

export type MockScript =
  | {
      kind: "http-error";
      status: number;
      body: unknown;
      headers?: Record<string, string>;
    }
  | {
      kind: "sse";
      events: Record<string, unknown>[];
      omitContentType?: boolean;
    };

interface CodeRecord {
  expectedClientId: string;
  codeChallenge: string;
  nonce: string;
  redirectUri: string;
  used: boolean;
  issuedScope: string;
  subject: string;
  expiredIdToken: boolean;
}

interface AccessTokenRecord {
  clientId: string;
  subject: string;
  expiresAt: number;
}

interface RefreshTokenRecord {
  clientId: string;
  subject: string;
  status: "active" | "rotated" | "revoked";
  expiresAt: number;
}

export interface StoredCall {
  namespace: string;
  encryptedContent: string;
}

export interface MockState {
  baseUrl: string;
  apiBase: string;
  keyPair: { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject };
  kid: string;
  lastRequestBody?: Record<string, unknown>;
  codes: Map<string, CodeRecord>;
  accessTokens: Map<string, AccessTokenRecord>;
  refreshTokens: Map<string, RefreshTokenRecord>;
  calls: Map<string, StoredCall>;
  scripts: MockScript[];
  responseRequests: Record<string, unknown>[];
  responseCount: number;
  tokenRequests: number;
  codeExchanges: number;
  refreshRequests: number;
  refreshSuccesses: number;
  revokeRequests: number;
  modelsRequests: number;
  discoveryRequests: number;
  jwksRequests: number;
  models: Array<Record<string, unknown>>;
  revocationShouldFail: boolean;
  grantedScope: string;
  accessTokenTtlMs: number;
  subject: string;
  refreshDelayMs: number;
  refreshOverride: { status: number; body: unknown } | null;
  issuedIdTokens: string[];
  lastRevocationForm?: Record<string, string>;
}

export interface RegisteredAuthorization {
  code: string;
  state: string;
  nonce: string;
  redirectUri: string;
  expectedClientId: string;
  makeCallbackUrl(options?: {
    clientId?: string | null;
    error?: string;
    state?: string;
    omitCode?: boolean;
  }): string;
}

export interface MockServer {
  state: MockState;
  baseUrl: string;
  apiBase: string;
  registerAuthorization(
    authorizeUrl: string,
    opts?: {
      nonceOverride?: string;
      subject?: string;
      expiredIdToken?: boolean;
    }
  ): RegisteredAuthorization;
  queueHttpError(status: number, body: unknown, headers?: Record<string, string>): void;
  queueSse(
    events: Record<string, unknown>[],
    opts?: { omitContentType?: boolean }
  ): void;
  revokeRefreshToken(token: string): void;
  close(): Promise<void>;
}

function parseUrlEncoded(text: string): Record<string, string> {
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function sendSse(
  res: http.ServerResponse,
  events: Record<string, unknown>[],
  omitContentType = false
): void {
  const headers: Record<string, string> = {
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  };
  if (!omitContentType) {
    headers["Content-Type"] = "text/event-stream; charset=utf-8";
  }
  res.writeHead(200, headers);
  for (const event of events) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

function validateAuthorizationUrl(baseUrl: string, authorizeUrl: string): URLSearchParams {
  const url = new URL(authorizeUrl);
  if (url.origin !== baseUrl) {
    throw new Error("Authorize URL is not on the mock auth origin");
  }
  if (url.pathname !== "/api/accounts/authorize") {
    throw new Error("Authorize URL has an unexpected path");
  }
  const p = url.searchParams;
  const clientId = p.get("client_id");
  if (!clientId) throw new Error("Authorize URL is missing client_id");
  if (clientId === "dynamic_agent_client") {
    if (p.get("agent_name_hint") !== "Feed2040") {
      throw new Error("First registration must send agent_name_hint=Feed2040");
    }
  } else {
    if (clientId !== MOCK_ISSUED_CLIENT_ID) {
      throw new Error("Authorize URL has an unexpected client_id");
    }
    if (p.has("agent_name_hint")) {
      throw new Error("Reauthorization must omit agent_name_hint");
    }
  }
  const hostId = p.get("ext_agent_host_id") ?? "";
  if (
    !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      hostId
    )
  ) {
    throw new Error("Authorize URL has an invalid ext_agent_host_id");
  }
  if (p.get("response_type") !== "code") {
    throw new Error("Authorize URL must use response_type=code");
  }
  const redirectUri = p.get("redirect_uri") ?? "";
  if (redirectUri !== "http://127.0.0.1:1455/auth/callback") {
    throw new Error("redirect_uri must be exactly http://127.0.0.1:1455/auth/callback");
  }
  const scope = p.get("scope") ?? "";
  const grantedTokens = scope.split(/\s+/).filter(Boolean);
  for (const required of MOCK_SCOPE.split(/\s+/)) {
    if (!grantedTokens.includes(required)) {
      throw new Error(`Authorize URL scope is missing ${required}`);
    }
  }
  if (p.get("resource") !== RESOURCE) {
    throw new Error("Authorize URL has the wrong resource");
  }
  for (const key of ["state", "nonce", "code_challenge"]) {
    if (!p.get(key)) throw new Error(`Authorize URL is missing ${key}`);
  }
  if (p.get("code_challenge_method") !== "S256") {
    throw new Error("Authorize URL must use PKCE S256");
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(p.get("code_challenge") ?? "")) {
    throw new Error("Authorize URL has an invalid S256 code_challenge");
  }
  if (p.has("code_verifier") || p.has("client_secret")) {
    throw new Error("Authorize URL must not contain code_verifier/client_secret");
  }
  return p;
}

function responseValidationError(
  res: http.ServerResponse,
  message: string,
  param = "input"
): void {
  sendJson(res, 400, {
    error: {
      message,
      type: "invalid_request_error",
      param,
      code: "subscription_sharing_unsupported_capability",
    },
  });
}

function validateResponsesBody(body: unknown, state: MockState): string | null {
  if (!isRecord(body)) return "Request body must be a JSON object";
  for (const key of FORBIDDEN_RESPONSE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      return `Unsupported field: ${key}`;
    }
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_RESPONSE_KEYS.includes(key)) {
      return `Unsupported field: ${key}`;
    }
  }
  if (typeof body.model !== "string" || !body.model) return "model is required";
  if (body.stream !== true) return "stream must be true";
  if (body.store !== false) return "store must be false";
  if (!Array.isArray(body.input)) return "input must be an array";
  if (body.reasoning !== undefined && !isRecord(body.reasoning)) {
    return "reasoning must be an object";
  }

  const toolsList = body.tools;
  const namespaceNames = new Set<string>();
  if (toolsList !== undefined) {
    if (!Array.isArray(toolsList)) return "tools must be an array";
    for (const tool of toolsList) {
      if (!isRecord(tool)) return "tool definition must be an object";
      if (tool.type === "function") {
        return "Top-level function tools are not supported; group tools in namespaces";
      }
      if (tool.type !== "namespace") {
        return `Unsupported tool type: ${String(tool.type)}`;
      }
      if (typeof tool.name !== "string" || !tool.name) {
        return "namespace tool requires name";
      }
      if (typeof tool.description !== "string" || !tool.description) {
        return "namespace tool requires description";
      }
      if (!Array.isArray(tool.tools) || tool.tools.length === 0) {
        return "namespace tool requires a non-empty tools array";
      }
      namespaceNames.add(tool.name);
      for (const inner of tool.tools) {
        if (!isRecord(inner) || inner.type !== "function") {
          return "namespace tools must contain function tools";
        }
        if (typeof inner.name !== "string" || !inner.name) {
          return "function tool requires name";
        }
        if (!isRecord(inner.parameters)) {
          return "function tool requires parameters object";
        }
        if (inner.namespace !== undefined) {
          return "nested function tool must not carry a namespace field";
        }
      }
    }
  }

  const input = body.input;
  for (const item of input) {
    if (!isRecord(item)) return "input items must be objects";
    if (item.role === "system") {
      return "Items with role system are rejected; use instructions or developer messages";
    }
  }

  const include = body.include;
  const hasEncryptedInclude =
    Array.isArray(include) && include.includes("reasoning.encrypted_content");
  const hasToolOutput = input.some(
    (item) => isRecord(item) && item.type === "function_call_output"
  );
  if ((toolsList !== undefined || hasToolOutput) && !hasEncryptedInclude) {
    return "include must request reasoning.encrypted_content";
  }

  if (hasToolOutput) {
    const functionCalls = input.filter(
      (item): item is Record<string, unknown> =>
        isRecord(item) && item.type === "function_call"
    );
    const reasoningItems = input.filter(
      (item): item is Record<string, unknown> =>
        isRecord(item) && item.type === "reasoning"
    );
    const outputs = input.filter(
      (item): item is Record<string, unknown> =>
        isRecord(item) && item.type === "function_call_output"
    );
    const hasEncryptedReasoning = reasoningItems.some(
      (item) =>
        typeof item.encrypted_content === "string" &&
        item.encrypted_content.length > 0
    );
    if (!hasEncryptedReasoning) {
      return "Continuation is missing encrypted reasoning";
    }
    for (const call of functionCalls) {
      if (typeof call.namespace !== "string" || !call.namespace) {
        return "Continuation function_call is missing namespace";
      }
      if (namespaceNames.size > 0 && !namespaceNames.has(call.namespace)) {
        return "Continuation function_call namespace is not present in tools";
      }
    }
    for (const output of outputs) {
      const callId = output.call_id;
      if (typeof callId !== "string" || !callId) {
        return "function_call_output requires call_id";
      }
      const matching = functionCalls.find((call) => call.call_id === callId);
      if (!matching) {
        return "function_call_output has no matching function_call";
      }
      const stored = state.calls.get(callId);
      if (stored) {
        if (matching.namespace !== stored.namespace) {
          return "Continuation function_call namespace does not match the original call";
        }
        const hasStoredReasoning = reasoningItems.some(
          (item) => item.encrypted_content === stored.encryptedContent
        );
        if (!hasStoredReasoning) {
          return "Continuation is missing the matching encrypted reasoning";
        }
      }
    }
  }
  return null;
}

function extractInputText(body: Record<string, unknown>): string {
  const parts: string[] = [];
  const input = body.input;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!isRecord(item) || typeof item.role !== "string") continue;
      if (typeof item.content === "string") parts.push(item.content);
      else if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isRecord(part) && typeof part.text === "string") parts.push(part.text);
        }
      }
    }
  }
  if (typeof body.instructions === "string") parts.push(body.instructions);
  return parts.join("\n");
}

export async function createMockServer(): Promise<MockServer> {
  const keyPair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "mock-key-1";
  const publicJwk = keyPair.publicKey.export({ format: "jwk" }) as Record<
    string,
    unknown
  >;
  let baseUrl = "";

  const state: MockState = {
    baseUrl: "",
    apiBase: "",
    keyPair,
    kid,
    codes: new Map(),
    accessTokens: new Map(),
    refreshTokens: new Map(),
    calls: new Map(),
    scripts: [],
    responseRequests: [],
    responseCount: 0,
    tokenRequests: 0,
    codeExchanges: 0,
    refreshRequests: 0,
    refreshSuccesses: 0,
    revokeRequests: 0,
    modelsRequests: 0,
    discoveryRequests: 0,
    jwksRequests: 0,
    models: [
      {
        slug: "gpt-mock-sol",
        display_name: "Mock Sol",
        visibility: "list",
        context_window: 200000,
        supported_reasoning_levels: [
          { effort: "low", description: "Low" },
          { effort: "medium", description: "Medium" },
          { effort: "high", description: "High" },
        ],
      },
      {
        slug: "gpt-mock-luna",
        display_name: "Mock Luna",
        visibility: "list",
        context_window: 128000,
        supported_reasoning_levels: [
          { effort: "none", description: "Off" },
          { effort: "low", description: "Low" },
          { effort: "medium", description: "Medium" },
        ],
      },
      {
        slug: "gpt-hidden-preview",
        display_name: "Hidden Preview",
        visibility: "hide",
      },
    ],
    revocationShouldFail: false,
    grantedScope: MOCK_SCOPE,
    accessTokenTtlMs: 3600_000,
    subject: DEFAULT_SUBJECT,
    refreshDelayMs: 0,
    refreshOverride: null,
    issuedIdTokens: [],
  };

  function signIdToken(claims: Record<string, unknown>): string {
    const header = { alg: "RS256", typ: "JWT", kid };
    const b64 = (obj: unknown) =>
      Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
    const signingInput = `${b64(header)}.${b64(claims)}`;
    const signature = crypto.sign(
      "RSA-SHA256",
      Buffer.from(signingInput, "utf8"),
      keyPair.privateKey
    );
    return `${signingInput}.${signature.toString("base64url")}`;
  }

  function issueAccessToken(
    clientId: string,
    subject: string
  ): string {
    const token = randomToken("at");
    state.accessTokens.set(token, {
      clientId,
      subject,
      expiresAt: Date.now() + state.accessTokenTtlMs,
    });
    return token;
  }

  function issueRefreshToken(clientId: string, subject: string): string {
    const token = randomToken("rt");
    state.refreshTokens.set(token, {
      clientId,
      subject,
      status: "active",
      expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
    });
    return token;
  }

  function authorizeBearer(req: http.IncomingMessage): string | null {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) return null;
    const token = header.slice("Bearer ".length).trim();
    const record = state.accessTokens.get(token);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) return null;
    return token;
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
    try {
      if (method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        state.discoveryRequests += 1;
        sendJson(res, 200, {
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/api/accounts/authorize`,
          token_endpoint: `${baseUrl}/api/accounts/oauth/token`,
          jwks_uri: `${baseUrl}/jwks`,
          revocation_endpoint: `${baseUrl}/revoke`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          scopes_supported: MOCK_SCOPE.split(" "),
        });
        return;
      }
      if (method === "GET" && url.pathname === "/jwks") {
        state.jwksRequests += 1;
        sendJson(res, 200, {
          keys: [{ ...publicJwk, kid, use: "sig", alg: "RS256" }],
        });
        return;
      }
      if (method === "POST" && url.pathname === "/api/accounts/oauth/token") {
        state.tokenRequests += 1;
        const form = parseUrlEncoded(await readRequestBody(req));
        if (form.grant_type === "authorization_code") {
          state.codeExchanges += 1;
          const codeRecord = state.codes.get(form.code ?? "");
          if (!codeRecord) {
            sendJson(res, 400, { error: "invalid_grant" });
            return;
          }
          if (!form.client_id || form.client_id === "dynamic_agent_client") {
            sendJson(res, 400, { error: "invalid_client" });
            return;
          }
          if (form.client_id !== codeRecord.expectedClientId) {
            sendJson(res, 400, { error: "invalid_client" });
            return;
          }
          if (codeRecord.used) {
            sendJson(res, 400, { error: "invalid_grant" });
            return;
          }
          if (form.redirect_uri !== codeRecord.redirectUri) {
            sendJson(res, 400, { error: "invalid_grant" });
            return;
          }
          if (form.resource !== RESOURCE) {
            sendJson(res, 400, { error: "invalid_target" });
            return;
          }
          const verifier = form.code_verifier ?? "";
          const computed = crypto
            .createHash("sha256")
            .update(verifier, "ascii")
            .digest("base64url");
          if (!verifier || computed !== codeRecord.codeChallenge) {
            sendJson(res, 400, { error: "invalid_grant" });
            return;
          }
          codeRecord.used = true;
          const refreshToken = issueRefreshToken(
            codeRecord.expectedClientId,
            codeRecord.subject
          );
          const accessToken = issueAccessToken(
            codeRecord.expectedClientId,
            codeRecord.subject
          );
          const now = Math.floor(Date.now() / 1000);
          const idToken = signIdToken({
            iss: baseUrl,
            aud: codeRecord.expectedClientId,
            sub: codeRecord.subject,
            iat: now,
            exp: now + (codeRecord.expiredIdToken ? -60 : 3600),
            nonce: codeRecord.nonce,
          });
          state.issuedIdTokens.push(idToken);
          sendJson(res, 200, {
            access_token: accessToken,
            refresh_token: refreshToken,
            id_token: idToken,
            token_type: "Bearer",
            expires_in: Math.floor(state.accessTokenTtlMs / 1000),
            scope: codeRecord.issuedScope,
            earliest_refresh_at: new Date(Date.now() + 60_000).toISOString(),
          });
          return;
        }
        if (form.grant_type === "refresh_token") {
          state.refreshRequests += 1;
          if (state.refreshOverride) {
            const { status, body } = state.refreshOverride;
            sendJson(res, status, body);
            return;
          }
          if (Object.prototype.hasOwnProperty.call(form, "scope")) {
            sendJson(res, 400, { error: "invalid_request" });
            return;
          }
          if (form.resource !== RESOURCE) {
            sendJson(res, 400, { error: "invalid_target" });
            return;
          }
          if (!form.client_id || form.client_id === "dynamic_agent_client") {
            sendJson(res, 400, { error: "invalid_client" });
            return;
          }
          const tokenRecord = state.refreshTokens.get(form.refresh_token ?? "");
          if (!tokenRecord) {
            sendJson(res, 400, { error: "invalid_grant" });
            return;
          }
          if (form.client_id !== tokenRecord.clientId) {
            sendJson(res, 400, { error: "invalid_client" });
            return;
          }
          if (tokenRecord.status === "rotated") {
            sendJson(res, 400, { error: "refresh_token_reused" });
            return;
          }
          if (tokenRecord.status === "revoked") {
            sendJson(res, 400, { error: "invalid_grant" });
            return;
          }
          if (tokenRecord.expiresAt <= Date.now()) {
            sendJson(res, 400, { error: "refresh_token_expired" });
            return;
          }
          tokenRecord.status = "rotated";
          const refreshToken = issueRefreshToken(
            tokenRecord.clientId,
            tokenRecord.subject
          );
          const accessToken = issueAccessToken(
            tokenRecord.clientId,
            tokenRecord.subject
          );
          state.refreshSuccesses += 1;
          if (state.refreshDelayMs > 0) {
            await sleep(state.refreshDelayMs);
          }
          sendJson(res, 200, {
            access_token: accessToken,
            refresh_token: refreshToken,
            token_type: "Bearer",
            expires_in: 3600,
            scope: state.grantedScope,
            earliest_refresh_at: new Date(Date.now() + 60_000).toISOString(),
          });
          return;
        }
        sendJson(res, 400, { error: "unsupported_grant_type" });
        return;
      }
      if (method === "POST" && url.pathname === "/revoke") {
        state.revokeRequests += 1;
        const form = parseUrlEncoded(await readRequestBody(req));
        state.lastRevocationForm = form;
        if (state.revocationShouldFail) {
          sendJson(res, 500, { error: "server_error" });
          return;
        }
        if (form.client_id !== MOCK_ISSUED_CLIENT_ID) {
          sendJson(res, 400, { error: "invalid_client" });
          return;
        }
        if (form.token_type_hint !== "refresh_token") {
          sendJson(res, 400, { error: "invalid_request" });
          return;
        }
        const record = state.refreshTokens.get(form.token ?? "");
        if (record) record.status = "revoked";
        res.writeHead(200, { "Content-Length": "0" });
        res.end();
        return;
      }
      if (method === "GET" && url.pathname === "/v1/models") {
        state.modelsRequests += 1;
        if (!authorizeBearer(req)) {
          sendJson(res, 401, {
            error: {
              message: "Invalid authentication credentials",
              type: "invalid_request_error",
              code: "invalid_api_key",
            },
          });
          return;
        }
        sendJson(res, 200, { object: "list", models: state.models });
        return;
      }
      if (method === "POST" && url.pathname === "/v1/responses") {
        if (!authorizeBearer(req)) {
          sendJson(res, 401, {
            error: {
              message: "Invalid authentication credentials",
              type: "invalid_request_error",
              code: "invalid_api_key",
            },
          });
          return;
        }
        const raw = await readRequestBody(req);
        let body: unknown;
        try {
          body = JSON.parse(raw) as unknown;
        } catch {
          sendJson(res, 400, {
            error: {
              message: "Request body is not valid JSON",
              type: "invalid_request_error",
              code: "invalid_request_error",
            },
          });
          return;
        }
        const validationError = validateResponsesBody(body, state);
        if (validationError) {
          responseValidationError(res, validationError);
          return;
        }
        const reqBody = body as Record<string, unknown>;
        state.lastRequestBody = reqBody;
        state.responseRequests.push(reqBody);
        state.responseCount += 1;
        const script = state.scripts.shift();
        if (script) {
          if (script.kind === "http-error") {
            sendJson(res, script.status, script.body, script.headers);
          } else {
            sendSse(res, script.events, script.omitContentType === true);
          }
          return;
        }

        const model = String(reqBody.model);
        const requestText = extractInputText(reqBody);
        let text = "Hello from the mock server.";
        if (requestText.includes("pong")) text = "pong";
        else if (requestText.includes("OK")) text = "OK";
        const built = buildStreamEvents({
          model,
          reasoningText: "Thinking briefly about the request.",
          text,
          reasoningTokens: 32,
          visibleTokens: 6,
          inputTokens: 40,
        });
        sendSse(res, built.events);
        return;
      }
      sendJson(res, 404, {
        error: {
          message: `Mock route not found: ${method} ${url.pathname}`,
          type: "invalid_request_error",
          code: "not_found",
        },
      });
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: {
            message: error instanceof Error ? error.message : "mock server error",
          },
        });
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  state.baseUrl = baseUrl;
  state.apiBase = `${baseUrl}/v1`;

  return {
    state,
    baseUrl,
    apiBase: state.apiBase,
    registerAuthorization(authorizeUrl, opts = {}) {
      const p = validateAuthorizationUrl(baseUrl, authorizeUrl);
      const clientIdParam = p.get("client_id")!;
      const expectedClientId =
        clientIdParam === "dynamic_agent_client"
          ? MOCK_ISSUED_CLIENT_ID
          : clientIdParam;
      const code = `code_${crypto.randomBytes(18).toString("base64url")}`;
      const stateParam = p.get("state")!;
      const nonceParam = opts.nonceOverride ?? p.get("nonce")!;
      const redirectUri = p.get("redirect_uri")!;
      state.codes.set(code, {
        expectedClientId,
        codeChallenge: p.get("code_challenge")!,
        nonce: nonceParam,
        redirectUri,
        used: false,
        issuedScope: state.grantedScope,
        subject: opts.subject ?? state.subject,
        expiredIdToken: opts.expiredIdToken === true,
      });
      return {
        code,
        state: stateParam,
        nonce: nonceParam,
        redirectUri,
        expectedClientId,
        makeCallbackUrl(options = {}) {
          const url = new URL(redirectUri);
          if (!options.omitCode) url.searchParams.set("code", code);
          url.searchParams.set("state", options.state ?? stateParam);
          url.searchParams.set("scope", state.grantedScope);
          if (options.clientId === undefined) {
            if (clientIdParam === "dynamic_agent_client") {
              url.searchParams.set("client_id", expectedClientId);
            }
          } else if (options.clientId !== null) {
            url.searchParams.set("client_id", options.clientId);
          }
          if (options.error) url.searchParams.set("error", options.error);
          return url.toString();
        },
      };
    },
    queueHttpError(status, body, headers) {
      state.scripts.push({ kind: "http-error", status, body, headers });
    },
    queueSse(events, opts) {
      state.scripts.push({
        kind: "sse",
        events,
        omitContentType: opts?.omitContentType,
      });
    },
    revokeRefreshToken(token) {
      const record = state.refreshTokens.get(token);
      if (record) record.status = "revoked";
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    },
  };
}
