export const CHATGPT_PLAN_KIND = "chatgpt-plan" as const;

export const OFFICIAL_AUTH_BASE = "https://auth.openai.com";
export const OFFICIAL_API_BASE = "https://api.openai.com/v1";
export const RESOURCE = OFFICIAL_API_BASE;
export const REQUIRED_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const FULL_SCOPE =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
export const CALLBACK_HOST = "127.0.0.1";
export const CALLBACK_PORT = "1455";
export const CALLBACK_PATH = "/auth/callback";
export const AGENT_NAME_HINT = "Feed2040";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const USAGE_URL = "https://chatgpt.com/settings/usage";
export const PENDING_TTL_MS = 10 * 60 * 1000;

export const PLAN_TOOL_NAMESPACE = {
  name: "feed2040",
  description: "Feed2040 library and action tools.",
} as const;

export interface PlanEndpoints {
  authBase: string;
  apiBase: string;
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "::1" || h === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(h);
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/**
 * Token-bearing endpoints are fixed constants. Tests and local development may
 * point them at a loopback mock server; a non-production env override is
 * accepted only when it is a loopback URL. Production ignores overrides.
 */
function resolveEndpointBase(
  envValue: string | undefined,
  official: string,
  label: string
): string {
  if (process.env.NODE_ENV === "production") return official;
  if (!envValue || !envValue.trim()) return official;
  const raw = trimTrailingSlash(envValue.trim());
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} override is not a valid URL`);
  }
  if (!isLoopbackUrl(raw)) {
    throw new Error(
      `${label} override must point to a loopback address; refusing to send credentials elsewhere`
    );
  }
  return trimTrailingSlash(parsed.toString());
}

export function resolvePlanEndpoints(
  env: Record<string, string | undefined> = process.env
): PlanEndpoints {
  return {
    authBase: resolveEndpointBase(
      env.CHATGPT_PLAN_AUTH_BASE_URL,
      OFFICIAL_AUTH_BASE,
      "Auth base URL"
    ),
    apiBase: resolveEndpointBase(
      env.CHATGPT_PLAN_API_BASE_URL,
      OFFICIAL_API_BASE,
      "API base URL"
    ),
  };
}

/**
 * Validate a URL discovered from the OIDC discovery document. It must stay on
 * the configured auth origin, and mock overrides must stay loopback.
 */
export function validateDiscoveredUrl(
  raw: string,
  authBase: string,
  label: string
): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Discovery returned an invalid ${label} URL`);
  }
  if (!sameOrigin(parsed.toString(), authBase)) {
    throw new Error(`Discovery returned a ${label} URL on an unexpected origin`);
  }
  const official = sameOrigin(authBase, OFFICIAL_AUTH_BASE);
  if (!official && !isLoopbackUrl(parsed.toString())) {
    throw new Error(
      `Discovery returned a non-loopback ${label} URL for a loopback auth base`
    );
  }
  if (official && parsed.protocol !== "https:") {
    throw new Error(`Discovery returned a non-HTTPS ${label} URL`);
  }
  return parsed.toString();
}
