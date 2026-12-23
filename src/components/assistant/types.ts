import type { ReasoningStyle } from "@/lib/ai/catalog";
import type { EffortLevel } from "@/lib/ai/effort";

export interface CurrentArticleInfo {
  id: string;
  title: string;
  url: string | null;
  sourceName: string | null;
}

export interface ContextItemDTO {
  id: string;
  kind: string;
  articleId: string | null;
  title: string;
  url: string | null;
  sourceName: string | null;
  createdAt: string;
}

export interface ConversationSummaryDTO {
  id: string;
  title: string | null;
  createdAt: string;
  lastMessageAt: string;
  referencesArticle: boolean;
}

export interface AssistantMessageMetadata {
  modelId?: string | null;
  modelLabel?: string | null;
  effort?: string | null;
  omittedTurns?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  status?: "streaming" | "complete" | "stopped" | "error";
  error?: string | null;
}

export interface ConversationMessageDTO {
  id: string;
  seq: number;
  role: "user" | "assistant";
  parts: Array<{ type: string; text?: string }>;
  status: "streaming" | "complete" | "stopped" | "error";
  error: string | null;
  modelId: string | null;
  modelLabel: string | null;
  effort: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  omittedTurns: number;
  createdAt: string;
}

export interface ConversationDetailDTO {
  id: string;
  title: string | null;
  createdAt: string;
  lastMessageAt: string;
  contextItems: ContextItemDTO[];
  messages: ConversationMessageDTO[];
}

export interface ChatModelDTO {
  id: string;
  modelId: string;
  displayName: string | null;
  contextLength: number | null;
  reasoningStyle: ReasoningStyle;
  effortValues: string[];
  defaultEffort: string;
  maxOutput: number | null;
}

export interface ChatProviderDTO {
  id: string;
  name: string;
  models: ChatModelDTO[];
}

export interface ChatModelsData {
  providers: ChatProviderDTO[];
  default: { modelId: string; effort: EffortLevel | null } | null;
}

export const PRESET_PROMPTS = [
  { label: "Key points", q: "What are the key points of this article?" },
  { label: "Simplify", q: "Explain this article in simple terms." },
  { label: "Why it matters", q: "Why does this matter and who is affected?" },
] as const;

export const MIN_SIDEBAR_WIDTH = 320;
export const MAX_SIDEBAR_WIDTH = 640;
export const DEFAULT_SIDEBAR_WIDTH = 400;
