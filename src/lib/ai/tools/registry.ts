import type { ToolSet } from "ai";
import { READ_TOOL_DEFINITIONS } from "./read-tools";
import { FETCH_URL_TOOL_DEFINITION } from "./fetch-url";
import { ACTION_TOOL_DEFINITIONS } from "./action-tools";
import { wrapToolForGate } from "./gate";
import type { ToolContext, ToolDefinition, ToolKind } from "./types";

export const TOOL_REGISTRY: readonly ToolDefinition[] = [
  ...READ_TOOL_DEFINITIONS,
  FETCH_URL_TOOL_DEFINITION,
  ...ACTION_TOOL_DEFINITIONS,
];

const BY_NAME = new Map<string, ToolDefinition>(
  TOOL_REGISTRY.map((def) => [def.name, def])
);

export function isKnownTool(name: string): boolean {
  return BY_NAME.has(name);
}

export function getToolDefinition(name: string): ToolDefinition | null {
  return BY_NAME.get(name) ?? null;
}

export function getToolDefinitions(filter?: {
  kind?: ToolKind;
  allowedNames?: ReadonlySet<string> | readonly string[];
}): ToolDefinition[] {
  const allowed =
    filter?.allowedNames instanceof Set
      ? filter.allowedNames
      : Array.isArray(filter?.allowedNames)
        ? new Set(filter.allowedNames)
        : null;

  return TOOL_REGISTRY.filter((def) => {
    if (filter?.kind && def.kind !== filter.kind) return false;
    if (allowed && !allowed.has(def.name)) return false;
    return true;
  });
}

export function buildToolSet(
  ctx: ToolContext,
  filter?: {
    kind?: ToolKind;
    allowedNames?: ReadonlySet<string> | readonly string[];
  }
): ToolSet {
  const defs = getToolDefinitions(filter);
  const tools: ToolSet = {};
  for (const def of defs) {
    tools[def.name] = wrapToolForGate(ctx, def, def.create(ctx));
  }
  return tools;
}
