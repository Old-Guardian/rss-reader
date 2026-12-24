/** Client-safe constants shared by settings, the assistant and agent routes. */

export const READING_ASSISTANT_NAME = "Reading assistant";
export const READING_ASSISTANT_ICON = "book-open";

export const AGENT_NAME_MAX = 60;
export const AGENT_PROMPT_MAX = 4000;
export const CUSTOM_INSTRUCTIONS_MAX = 4000;
export const AGENT_MAX_STARTER_PROMPTS = 6;
export const AGENT_STARTER_PROMPT_MAX = 500;
export const AGENT_MAX_PER_USER = 50;

export const AGENT_ICON_KEYS = [
  "bot",
  "book-open",
  "newspaper",
  "sparkles",
  "globe",
  "microscope",
  "scale",
  "code",
  "terminal",
  "languages",
  "pen-line",
  "graduation-cap",
  "lightbulb",
  "compass",
  "wrench",
  "briefcase",
] as const;

export type AgentIconKey = (typeof AGENT_ICON_KEYS)[number];

export function isAgentIconKey(value: string): value is AgentIconKey {
  return (AGENT_ICON_KEYS as readonly string[]).includes(value);
}

/** Character count used by both the client counters and server validation. */
export function countChars(value: string): number {
  return value.length;
}
