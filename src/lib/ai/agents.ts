/**
 * Server-only resolver for a conversation's effective agent. The Reading
 * assistant is not a database row: it has no extra prompt, no default model and
 * always gets every tool currently in the registry (including new ones).
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  ALL_REGISTRY_TOOL_NAMES,
} from "@/lib/ai/tools/registry";
import type { EffortLevel } from "./effort";
import {
  READING_ASSISTANT_ICON,
  READING_ASSISTANT_NAME,
} from "./agents-shared";

export interface EffectiveAgent {
  /** Live custom agent id, or null for the Reading assistant / a deleted agent. */
  id: string | null;
  name: string;
  icon: string;
  prompt: string;
  /** Known tool names allowed for this agent (filtered against current registry). */
  allowedToolNames: string[];
  defaultModelId: string | null;
  defaultEffort: EffortLevel | null;
  /** True when the conversation referenced an agent that has since been deleted. */
  deleted: boolean;
  /** The deleted agent's last known name, so old conversations can say so. */
  previousName: string | null;
}

const ALL_TOOLS: string[] = [...ALL_REGISTRY_TOOL_NAMES];
const EFFORT_LEVELS = new Set(["off", "low", "medium", "high"]);

function parseEffort(value: string | null | undefined): EffortLevel | null {
  return value && EFFORT_LEVELS.has(value) ? (value as EffortLevel) : null;
}

/** Keep only tools that still exist; never add tools the agent did not allow. */
export function filterKnownToolNames(tools: readonly string[]): string[] {
  const allowed = new Set(tools);
  return ALL_REGISTRY_TOOL_NAMES.filter((name) => allowed.has(name));
}

export function readingAssistant(): EffectiveAgent {
  return {
    id: null,
    name: READING_ASSISTANT_NAME,
    icon: READING_ASSISTANT_ICON,
    prompt: "",
    allowedToolNames: [...ALL_TOOLS],
    defaultModelId: null,
    defaultEffort: null,
    deleted: false,
    previousName: null,
  };
}

export function customAgentToEffective(agent: {
  id: string;
  name: string;
  icon: string;
  prompt: string;
  modelId: string | null;
  effort: string | null;
  tools: string[];
}): EffectiveAgent {
  return {
    id: agent.id,
    name: agent.name,
    icon: agent.icon,
    prompt: agent.prompt,
    allowedToolNames: filterKnownToolNames(agent.tools),
    defaultModelId: agent.modelId,
    defaultEffort: agent.modelId ? parseEffort(agent.effort) : null,
    deleted: false,
    previousName: null,
  };
}

export async function loadAgentForUser(
  agentId: string,
  userId: string
): Promise<EffectiveAgent | null> {
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, userId },
    select: {
      id: true,
      name: true,
      icon: true,
      prompt: true,
      modelId: true,
      effort: true,
      tools: true,
    },
  });
  return agent ? customAgentToEffective(agent) : null;
}

export async function loadConversationAgent(opts: {
  userId: string;
  agentId: string | null;
  agentName: string | null;
}): Promise<EffectiveAgent> {
  if (!opts.agentId) {
    const reading = readingAssistant();
    if (opts.agentName) {
      return {
        ...reading,
        deleted: true,
        previousName: opts.agentName,
      };
    }
    return reading;
  }
  const live = await prisma.agent.findFirst({
    where: { id: opts.agentId, userId: opts.userId },
    select: {
      id: true,
      name: true,
      icon: true,
      prompt: true,
      modelId: true,
      effort: true,
      tools: true,
    },
  });
  if (live) return customAgentToEffective(live);
  // The relation should have been cleared on delete, but fall back safely.
  const reading = readingAssistant();
  return {
    ...reading,
    deleted: true,
    previousName: opts.agentName,
  };
}


/**
 * Current effective allowed tool names for a conversation, optionally using a
 * transaction client so an approval claim and permission check are atomic.
 */
export async function loadAllowedToolNamesForConversation(
  client: Pick<PrismaClient, "conversation" | "agent"> | Prisma.TransactionClient,
  userId: string,
  conversationId: string
): Promise<string[] | null> {
  const conv = await client.conversation.findUnique({
    where: { id: conversationId },
    select: { agentId: true, agentName: true },
  });
  if (!conv) return null;
  if (!conv.agentId) return [...ALL_TOOLS];
  const agent = await client.agent.findFirst({
    where: { id: conv.agentId, userId },
    select: { tools: true },
  });
  if (!agent) return [...ALL_TOOLS];
  return filterKnownToolNames(agent.tools);
}

export async function loadConversationAgentById(
  conversationId: string,
  userId: string
): Promise<EffectiveAgent | null> {
  const conv = await prisma.conversation.findFirst({
    where: { id: conversationId, userId },
    select: { agentId: true, agentName: true },
  });
  if (!conv) return null;
  return loadConversationAgent({
    userId,
    agentId: conv.agentId,
    agentName: conv.agentName,
  });
}

export function agentDisplay(agent: EffectiveAgent) {
  return {
    id: agent.id,
    name: agent.name,
    icon: agent.icon,
    deleted: agent.deleted,
    previousName: agent.previousName,
    prompt: agent.prompt,
    tools: agent.allowedToolNames,
    modelId: agent.defaultModelId,
    effort: agent.defaultEffort,
  };
}
