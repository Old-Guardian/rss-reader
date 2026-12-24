import type { ProviderKind, ReasoningStyle } from "@/lib/ai/catalog";
import type { EffortLevel } from "@/lib/ai/effort";
import type { UIMessage } from "ai";

export interface CurrentArticleInfo {
  id: string;
  title: string;
  url: string | null;
  sourceName: string | null;
  estimatedTokens?: number;
}

export interface ContextItemDTO {
  id: string;
  messageId: string | null;
  kind: string;
  articleId: string | null;
  title: string;
  url: string | null;
  sourceName: string | null;
  estimatedTokens: number;
  createdAt: string;
}

export interface ArticleSearchResult {
  id: string;
  title: string;
  url: string;
  sourceName: string | null;
  isSaved: boolean;
  estimatedTokens: number;
}

export interface ConversationSummaryDTO {
  id: string;
  title: string | null;
  createdAt: string;
  lastMessageAt: string;
  referencesArticle: boolean;
}

export interface ConversationApprovalDTO {
  id: string;
  messageId: string;
  toolCallId: string;
  toolName: string;
  preview: unknown;
  order: number;
  status: "pending" | "executing" | "done" | "failed" | "rejected" | "unknown";
  error: string | null;
  createdAt: string;
  answeredAt: string | null;
  auto: boolean;
}

export interface AssistantMessageMetadata {
  estimatedTokens?: number;
  seq?: number;
  createdAt?: string;
  modelId?: string | null;
  modelLabel?: string | null;
  effort?: string | null;
  omittedTurns?: number;
  truncatedItemIds?: string[];
  inputTokens?: number | null;
  lastStepInputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  toolStepLimitReached?: boolean;
  budgetLimitReached?: boolean;
  status?: "streaming" | "awaiting_approval" | "complete" | "stopped" | "error";
  error?: string | null;
  approvals?: ConversationApprovalDTO[];
  hasExecutedActions?: boolean;
}

export type AssistantUIMessage = UIMessage<AssistantMessageMetadata>;

export interface ConversationMessageDTO {
  id: string;
  seq: number;
  role: "user" | "assistant";
  parts: Array<Record<string, unknown>>;
  estimatedTokens?: number;
  status: "streaming" | "awaiting_approval" | "complete" | "stopped" | "error";
  error: string | null;
  modelId: string | null;
  modelLabel: string | null;
  effort: string | null;
  inputTokens: number | null;
  lastStepInputTokens?: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  omittedTurns: number;
  truncatedItemIds: string[];
  toolStepLimitReached?: boolean;
  budgetLimitReached?: boolean;
  createdAt: string;
  approvals?: ConversationApprovalDTO[];
  hasExecutedActions?: boolean;
}

export interface ConversationCompactionDTO {
  id: string;
  throughMessageId: string;
  throughSeq: number;
  summary: string;
  modelLabel: string | null;
  effort: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  createdAt: string;
}

export interface PendingArticleRefDTO {
  id: string;
  title: string;
  url: string | null;
  sourceName: string | null;
  estimatedTokens: number;
}

export interface PendingChatRequestDTO {
  action: "send" | "edit" | "regenerate";
  targetMessageId: string | null;
  text: string;
  attachArticles: PendingArticleRefDTO[];
  keepContextItemIds: string[];
}

export interface ConversationActivityDTO {
  phase: "compacting" | "generating";
  pending: PendingChatRequestDTO | null;
}

export interface AgentDTO {
  id: string;
  name: string;
  icon: string;
  prompt: string;
  modelId: string | null;
  effort: EffortLevel | null;
  tools: string[];
  starterPrompts: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface ConversationAgentDTO {
  id: string | null;
  name: string;
  icon: string;
  deleted: boolean;
  previousName: string | null;
  prompt?: string;
  tools?: string[];
  modelId?: string | null;
  effort?: EffortLevel | null;
}

export interface ConversationDetailDTO {
  id: string;
  title: string | null;
  agent?: ConversationAgentDTO | null;
  createdAt: string;
  lastMessageAt: string;
  contextItems: ContextItemDTO[];
  messages: ConversationMessageDTO[];
  compaction: ConversationCompactionDTO | null;
  activity: ConversationActivityDTO | null;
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
  supportsTools: boolean;
  effectiveKind: ProviderKind;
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

export const MAX_ATTACHED_ARTICLES = 10;

export const MIN_SIDEBAR_WIDTH = 320;
export const MAX_SIDEBAR_WIDTH = 640;
export const DEFAULT_SIDEBAR_WIDTH = 400;
