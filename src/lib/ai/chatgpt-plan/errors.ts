import { USAGE_URL } from "./config";

export type PlanErrorReason =
  | "usage_limit"
  | "reauthorization_required"
  | "multiple_users"
  | "not_eligible"
  | "model_unavailable"
  | "unsupported"
  | "temporary";

export const USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";

export const TERMINAL_REFRESH_ERRORS = [
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
] as const;

export function isTerminalRefreshError(code: string | undefined): boolean {
  return Boolean(code && (TERMINAL_REFRESH_ERRORS as readonly string[]).includes(code));
}

export function planErrorMessage(reason: PlanErrorReason): string {
  switch (reason) {
    case "usage_limit":
      return `ChatGPT plan usage limit reached. Check your usage at ${USAGE_URL}, or choose another model.`;
    case "reauthorization_required":
      return "Your ChatGPT plan connection needs to be reconnected. Open Settings → AI and choose Continue with ChatGPT.";
    case "multiple_users":
      return "ChatGPT plan connections only work when this instance has exactly one user. This instance has more than one user, so the connection is paused.";
    case "not_eligible":
      return "Your ChatGPT account is not eligible to use its plan with Feed2040.";
    case "model_unavailable":
      return "This model is not available on your ChatGPT plan. Choose another model in Settings → AI.";
    case "unsupported":
      return "The ChatGPT plan connection does not support this request.";
    case "temporary":
      return "The ChatGPT plan service is temporarily unavailable. Try again in a moment.";
  }
}

export interface PlanErrorOptions {
  code?: string;
  param?: string;
  status?: number;
  /** Overrides the default user-facing message only for safe, clear messages. */
  message?: string;
  cause?: unknown;
}

export class PlanError extends Error {
  readonly planError = true as const;
  readonly reason: PlanErrorReason;
  readonly code?: string;
  readonly param?: string;
  readonly status?: number;
  readonly userMessage: string;

  constructor(reason: PlanErrorReason, options: PlanErrorOptions | string = {}) {
    const opts: PlanErrorOptions =
      typeof options === "string" ? { message: options } : options;
    const userMessage = opts.message ?? planErrorMessage(reason);
    super(userMessage);
    this.name = "PlanError";
    this.reason = reason;
    this.code = opts.code;
    this.param = opts.param;
    this.status = opts.status;
    this.userMessage = userMessage;
    if (opts.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }
}

export type LoginErrorReason =
  | "invalid_callback"
  | "state_mismatch"
  | "expired"
  | "no_pending"
  | "denied"
  | "missing_client_id"
  | "client_id_mismatch"
  | "token_exchange"
  | "id_token"
  | "scope_missing"
  | "cancelled"
  | "temporary";

export class LoginError extends Error {
  readonly reason: LoginErrorReason;

  constructor(reason: LoginErrorReason, message: string) {
    super(message);
    this.name = "LoginError";
    this.reason = reason;
  }
}

export function extractScopes(body: unknown): string[] {
  if (!isRecord(body)) return [];
  if (typeof body.scope === "string") {
    return body.scope.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(body.scopes)) {
    return body.scopes.filter(
      (s): s is string => typeof s === "string" && s.length > 0
    );
  }
  return [];
}

export function extractOAuthErrorCode(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  if (typeof body.error === "string") return body.error;
  if (isRecord(body.error) && typeof body.error.code === "string") {
    return body.error.code;
  }
  if (typeof body.code === "string") return body.code;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface ApiErrorInfo {
  code?: string;
  param?: string;
  type?: string;
  message?: string;
  detail?: string;
}

export function extractApiErrorInfo(body: unknown): ApiErrorInfo {
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith("{")) {
      try {
        return extractApiErrorInfo(JSON.parse(trimmed) as unknown);
      } catch {
        return { detail: trimmed.slice(0, 300) };
      }
    }
    return { detail: trimmed.slice(0, 300) };
  }
  if (!isRecord(body)) return {};
  const errorObj = isRecord(body.error) ? body.error : undefined;
  if (errorObj) {
    return {
      code: stringField(errorObj, "code"),
      param: stringField(errorObj, "param"),
      type: stringField(errorObj, "type"),
      message: stringField(errorObj, "message"),
      detail: stringField(body, "detail"),
    };
  }
  if (typeof body.error === "string") {
    return {
      code: body.error,
      message: stringField(body, "error_description"),
    };
  }
  return {
    code: stringField(body, "code"),
    param: stringField(body, "param"),
    type: stringField(body, "type"),
    message: stringField(body, "message"),
    detail: stringField(body, "detail"),
  };
}

export function reasonForApiError(
  status: number | undefined,
  code: string | undefined
): PlanErrorReason {
  if (code === USAGE_LIMIT_CODE) return "usage_limit";
  if (code === "subscription_sharing_user_not_eligible") return "not_eligible";
  if (
    code === "subscription_sharing_invalid_user" ||
    (code && code.startsWith("chatpass_v2_"))
  ) {
    return "reauthorization_required";
  }
  if (
    code === "subscription_sharing_unsupported_capability" ||
    code === "subscription_sharing_route_not_supported"
  ) {
    return "unsupported";
  }
  if (
    code === "model_not_found" ||
    code === "model_unavailable" ||
    status === 404
  ) {
    return "model_unavailable";
  }
  if (status === 401) return "reauthorization_required";
  if (status === 403) return "not_eligible";
  if (status === 400 || status === 422) return "unsupported";
  return "temporary";
}

export function planErrorFromApi(
  status: number | undefined,
  body: unknown
): PlanError {
  const info = extractApiErrorInfo(body);
  const reason = reasonForApiError(status, info.code);
  return new PlanError(reason, {
    code: info.code,
    param: info.param,
    status,
  });
}

function objectField(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

function codeFromErrorLike(error: Record<string, unknown>): string | undefined {
  const direct = stringField(error, "code");
  if (direct) return direct;
  const data = objectField(error, "data");
  if (data) {
    const directData = stringField(data, "code");
    if (directData) return directData;
    const errorObj = objectField(data, "error");
    if (errorObj) {
      const nested = stringField(errorObj, "code");
      if (nested) return nested;
    }
    const response = objectField(data, "response");
    if (response) {
      const responseError = objectField(response, "error");
      if (responseError) {
        const nested = stringField(responseError, "code");
        if (nested) return nested;
      }
    }
    const fromBody = extractApiErrorInfo(data).code;
    if (fromBody) return fromBody;
  }
  const errorObj = objectField(error, "error");
  if (errorObj) {
    const nested = stringField(errorObj, "code");
    if (nested) return nested;
  }
  const body = error.responseBody;
  if (typeof body === "string" || isRecord(body)) {
    const fromBody = extractApiErrorInfo(body).code;
    if (fromBody) return fromBody;
  }
  return undefined;
}

function paramFromErrorLike(error: Record<string, unknown>): string | undefined {
  const direct = stringField(error, "param");
  if (direct) return direct;
  const data = objectField(error, "data");
  if (data) {
    const fromData = extractApiErrorInfo(data).param;
    if (fromData) return fromData;
    const errorObj = objectField(data, "error");
    if (errorObj) {
      const nested = stringField(errorObj, "param");
      if (nested) return nested;
    }
  }
  return undefined;
}

const PLAN_REASONS = new Set<string>([
  "usage_limit",
  "reauthorization_required",
  "multiple_users",
  "not_eligible",
  "model_unavailable",
  "unsupported",
  "temporary",
]);

/**
 * Unwrap a PlanError through AI SDK wrappers (RetryError, APICallError causes,
 * StreamProviderError data). Returns null for errors unrelated to a plan.
 */
export function unwrapPlanError(
  error: unknown,
  seen: Set<unknown> = new Set()
): PlanError | null {
  if (!error || typeof error !== "object") return null;
  if (seen.has(error)) return null;
  seen.add(error);

  if (error instanceof PlanError) return error;

  if (isRecord(error)) {
    if (error.planError === true && typeof error.reason === "string" && PLAN_REASONS.has(error.reason)) {
      const message =
        typeof error.userMessage === "string"
          ? error.userMessage
          : typeof error.message === "string"
            ? error.message
            : planErrorMessage(error.reason as PlanErrorReason);
      return new PlanError(error.reason as PlanErrorReason, {
        code: stringField(error, "code"),
        param: stringField(error, "param"),
        status: typeof error.status === "number" ? error.status : undefined,
        message,
      });
    }

    const nested: unknown[] = [];
    if (error.lastError !== undefined) nested.push(error.lastError);
    if (error.cause !== undefined) nested.push(error.cause);
    if (Array.isArray(error.errors)) nested.push(...error.errors);
    for (const child of nested) {
      const found = unwrapPlanError(child, seen);
      if (found) return found;
    }

    const code = codeFromErrorLike(error);
    const name = typeof error.name === "string" ? error.name : "";
    const status =
      typeof error.statusCode === "number"
        ? error.statusCode
        : typeof error.status === "number"
          ? error.status
          : undefined;
    const hasPlanCode =
      code === USAGE_LIMIT_CODE ||
      code === "subscription_sharing_user_not_eligible" ||
      code === "subscription_sharing_unsupported_capability" ||
      code === "subscription_sharing_route_not_supported" ||
      code === "subscription_sharing_invalid_user" ||
      code === "subscription_sharing_usage_unavailable" ||
      code === "subscription_sharing_user_unavailable" ||
      (code !== undefined && code.startsWith("chatpass_v2_"));
    if (hasPlanCode) {
      return new PlanError(reasonForApiError(status, code), {
        code,
        param: paramFromErrorLike(error),
        status,
      });
    }
    void name;
  }
  return null;
}

export function isUsageLimitError(error: unknown): boolean {
  return unwrapPlanError(error)?.reason === "usage_limit";
}

/** Convert a stream/provider error part into a PlanError. */
export function toPlanError(error: unknown): PlanError {
  const found = unwrapPlanError(error);
  if (found) return found;
  if (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    return new PlanError("temporary", { cause: error });
  }
  if (isRecord(error)) {
    const code = codeFromErrorLike(error);
    const status =
      typeof error.statusCode === "number" ? error.statusCode : undefined;
    return new PlanError(reasonForApiError(status, code), {
      code,
      param: paramFromErrorLike(error),
      status,
      cause: error,
    });
  }
  return new PlanError("temporary", { cause: error });
}
