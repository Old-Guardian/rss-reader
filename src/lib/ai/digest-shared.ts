export type DigestIncompleteReason = "usage_limit";

const INCOMPLETE_MESSAGES: Record<DigestIncompleteReason, string> = {
  usage_limit:
    "Incomplete: the ChatGPT plan usage limit was reached before this briefing was finished.",
};

export function digestIncompleteNotice(reason?: string | null): string | null {
  if (!reason) return null;
  if (reason === "usage_limit") return INCOMPLETE_MESSAGES.usage_limit;
  return "Incomplete: this briefing was not finished.";
}
