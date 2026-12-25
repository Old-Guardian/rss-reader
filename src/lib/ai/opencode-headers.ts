import { createHash, randomUUID } from "node:crypto";

const OPENCODE_HOSTNAME = "opencode.ai";
const SESSION_ID_DOMAIN = "feed2040:opencode-session:";
const SESSION_ID_LENGTH = 32;

export const OPENCODE_USER_AGENT = "Feed2040/1.0";

export function isOpenCodeBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === OPENCODE_HOSTNAME
    );
  } catch {
    return false;
  }
}

export function deriveOpenCodeSessionId(
  conversationId?: string | null
): string {
  if (!conversationId) return randomUUID();
  return createHash("sha256")
    .update(`${SESSION_ID_DOMAIN}${conversationId}`)
    .digest("hex")
    .slice(0, SESSION_ID_LENGTH);
}

export function buildOpenCodeHeaders(
  baseUrl: string | null | undefined,
  conversationId?: string | null
): Record<string, string> | undefined {
  if (!isOpenCodeBaseUrl(baseUrl)) return undefined;
  return {
    "x-opencode-session": deriveOpenCodeSessionId(conversationId),
    "User-Agent": OPENCODE_USER_AGENT,
  };
}

/**
 * Wrap fetch so the OpenCode headers survive AI SDK core call options that
 * overwrite User-Agent, while keeping any SDK suffix appended to it.
 */
export function createOpenCodeFetch(
  headers: Record<string, string>
): typeof fetch {
  return (input, init) => {
    const merged = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    const userAgent = headers["User-Agent"];
    if (userAgent) {
      const existing = merged.get("user-agent");
      if (
        !existing ||
        !existing.toLowerCase().startsWith(userAgent.toLowerCase())
      ) {
        merged.set("user-agent", existing ? `${userAgent} ${existing}` : userAgent);
      }
    }
    const sessionId = headers["x-opencode-session"];
    if (sessionId) merged.set("x-opencode-session", sessionId);
    return globalThis.fetch(input, { ...init, headers: merged });
  };
}
