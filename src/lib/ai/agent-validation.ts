import { z } from "zod";
import { isCatalogToolName } from "@/lib/ai/tools/catalog";
import {
  AGENT_ICON_KEYS,
  AGENT_MAX_STARTER_PROMPTS,
  AGENT_NAME_MAX,
  AGENT_PROMPT_MAX,
  AGENT_STARTER_PROMPT_MAX,
  countChars,
} from "@/lib/ai/agents-shared";

export const agentEffortSchema = z.enum(["off", "low", "medium", "high"]);

export const agentToolsSchema = z
  .array(z.string())
  .transform((names) => [...new Set(names)])
  .superRefine((names, ctx) => {
    for (const name of names) {
      if (!isCatalogToolName(name)) {
        ctx.addIssue({ code: "custom", message: `Unknown tool "${name}".` });
      }
    }
  });

export const agentStarterPromptsSchema = z
  .array(z.string())
  .transform((items) => items.map((item) => item.trim()).filter(Boolean))
  .superRefine((items, ctx) => {
    if (items.length > AGENT_MAX_STARTER_PROMPTS) {
      ctx.addIssue({
        code: "custom",
        message: `At most ${AGENT_MAX_STARTER_PROMPTS} starter prompts are allowed.`,
      });
    }
    if (items.some((item) => countChars(item) > AGENT_STARTER_PROMPT_MAX)) {
      ctx.addIssue({
        code: "custom",
        message: `Each starter prompt must be at most ${AGENT_STARTER_PROMPT_MAX} characters.`,
      });
    }
  });

export const agentNameSchema = z
  .string()
  .trim()
  .min(1, "Name is required")
  .max(AGENT_NAME_MAX, `Name must be at most ${AGENT_NAME_MAX} characters`);

export const agentPromptSchema = z
  .string()
  .max(AGENT_PROMPT_MAX, `Prompt must be at most ${AGENT_PROMPT_MAX} characters`);

export const agentModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .nullable();

export const createAgentSchema = z.object({
  name: agentNameSchema,
  icon: z.enum(AGENT_ICON_KEYS),
  prompt: agentPromptSchema.optional().default(""),
  modelId: agentModelIdSchema.optional(),
  effort: agentEffortSchema.nullable().optional(),
  tools: agentToolsSchema.optional(),
  starterPrompts: agentStarterPromptsSchema.optional().default([]),
});

export const updateAgentSchema = z.object({
  name: agentNameSchema.optional(),
  icon: z.enum(AGENT_ICON_KEYS).optional(),
  prompt: agentPromptSchema.optional(),
  modelId: agentModelIdSchema.optional(),
  effort: agentEffortSchema.nullable().optional(),
  tools: agentToolsSchema.optional(),
  starterPrompts: agentStarterPromptsSchema.optional(),
});

export function serializeAgent(agent: {
  id: string;
  name: string;
  icon: string;
  prompt: string;
  modelId: string | null;
  effort: string | null;
  tools: string[];
  starterPrompts: string[];
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: agent.id,
    name: agent.name,
    icon: agent.icon,
    prompt: agent.prompt,
    modelId: agent.modelId,
    effort: agent.effort,
    tools: agent.tools,
    starterPrompts: agent.starterPrompts,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
  };
}
