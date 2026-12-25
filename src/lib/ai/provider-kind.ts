import type { ProviderKind } from "./catalog";

export function isOfficialOpenAIBaseUrl(url: string | null | undefined): boolean {
  if (!url || !url.trim()) return true;
  try {
    const parsed = new URL(url.trim());
    return parsed.hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

/**
 * Effective runtime provider kind. The server default OpenAI provider points at
 * `OPENAI_BASE_URL` when configured; non-OpenAI endpoints only speak chat
 * completions, so treat them as OpenAI-compatible without changing the stored
 * provider row. User-configured providers always keep their chosen kind.
 */
export function effectiveProviderKind(
  kind: ProviderKind,
  source: string,
  baseUrl: string | null | undefined
): ProviderKind {
  if (kind === "chatgpt-plan") return kind;
  if (kind === "openai" && source === "server" && !isOfficialOpenAIBaseUrl(baseUrl)) {
    return "openai-compatible";
  }
  return kind;
}
