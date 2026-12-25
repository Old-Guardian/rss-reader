import type { EffortLevel } from "@/lib/ai/effort";

export type ProviderKind =
  | "openai"
  | "anthropic"
  | "openai-compatible"
  | "chatgpt-plan";
export type ReasoningStyle = "effort" | "budget" | "toggle" | null;
export type AITask = "chat" | "summary" | "translation" | "briefing" | "suggestions";

export interface ModelDTO {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string | null;
  contextLength: number | null;
  maxOutput: number | null;
  reasoningStyle: ReasoningStyle;
  effortValues: string[];
  supportsTools: boolean;
  capabilitySource: string;
  defaultEffort: string;
  available: boolean;
}

export type PlanStatus =
  | "not_connected"
  | "awaiting_callback"
  | "connected"
  | "needs_reconnect"
  | "paused";

export interface PlanConnectionDTO {
  status: PlanStatus;
  usageUrl: string;
  pendingExpiresAt: string | null;
  issuedClientRegistered: boolean;
  scheduledUseAllowed: boolean;
  affectedTasks?: AITask[];
  affectedAgents?: Array<{ id: string; name: string }>;
}

export interface ProviderDTO {
  id: string;
  name: string;
  kind: ProviderKind;
  source: "user" | "server";
  baseUrl: string | null;
  hasApiKey: boolean;
  apiKeyMask: string | null;
  serverConfigured: boolean;
  models: ModelDTO[];
  plan?: PlanConnectionDTO | null;
}

export interface AgentSettingDTO {
  id: string;
  name: string;
  icon: string;
  prompt: string;
  modelId: string | null;
  effort: EffortLevel | null;
  tools: string[];
  starterPrompts: string[];
}

export interface TaskSettingDTO {
  task: AITask;
  modelId: string | null;
  effort: EffortLevel | null;
  instructions: string;
}

export interface PresetCommandSettingDTO {
  id: string;
  name: string;
  nameKey: string;
  prompt: string;
  position: number;
}

export const KIND_META: Record<
  ProviderKind,
  { label: string; defaultUrl: string; urlPlaceholder: string; requiresUrl: boolean }
> = {
  openai: {
    label: "OpenAI",
    defaultUrl: "https://api.openai.com/v1",
    urlPlaceholder: "https://api.openai.com/v1",
    requiresUrl: false,
  },
  anthropic: {
    label: "Anthropic",
    defaultUrl: "https://api.anthropic.com",
    urlPlaceholder: "https://api.anthropic.com",
    requiresUrl: false,
  },
  "openai-compatible": {
    label: "OpenAI Compatible",
    defaultUrl: "",
    urlPlaceholder: "https://openrouter.ai/api/v1",
    requiresUrl: true,
  },
  "chatgpt-plan": {
    label: "ChatGPT plan",
    defaultUrl: "",
    urlPlaceholder: "",
    requiresUrl: false,
  },
};

export const TASK_META: Array<{
  task: AITask;
  label: string;
  description: string;
}> = [
  {
    task: "chat",
    label: "Chat default",
    description: "Assistant sidebar conversations and fallback for unset tasks.",
  },
  {
    task: "summary",
    label: "Summaries",
    description: "Article summaries and the briefing scoring step.",
  },
  {
    task: "translation",
    label: "Translation",
    description: "Full-article HTML translation.",
  },
  {
    task: "briefing",
    label: "Daily briefing",
    description: "Synthesizing the daily briefing narrative across articles.",
  },
  {
    task: "suggestions",
    label: "Suggestions",
    description: "Tag and category suggestions.",
  },
];

export function formatContext(tokens: number | null): string {
  if (!tokens) return "—";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}
