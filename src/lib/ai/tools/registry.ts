import type { ToolSet } from "ai";
import { READ_TOOL_DEFINITIONS } from "./read-tools";
import type { ToolContext, ToolDefinition, ToolKind } from "./types";

export const TOOL_REGISTRY: readonly ToolDefinition[] = [
  ...READ_TOOL_DEFINITIONS,
];

const BY_NAME = new Map<string, ToolDefinition>(
  TOOL_REGISTRY.map((def) => [def.name, def])
);

export function isKnownTool(name: string): boolean {
  return BY_NAME.has(name);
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
    tools[def.name] = def.create(ctx);
  }
  return tools;
}
