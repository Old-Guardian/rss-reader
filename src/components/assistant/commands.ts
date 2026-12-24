import {
  filterPresetCommands,
  presetCommandNameKey,
} from "@/lib/ai/preset-commands-shared";

export interface SlashTrigger {
  start: number;
  caret: number;
  query: string;
}

/**
 * The `/` a preset command menu may open for. Must be at the start of the
 * input or after whitespace, on the caret's line, and not suppressed; the
 * query cannot start with whitespace (so `and / or` does not trigger).
 */
export function detectSlashCommand(
  value: string,
  caret: number,
  suppressedIndices: Set<number>
): SlashTrigger | null {
  if (caret < 0 || caret > value.length) return null;
  const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
  let slash = -1;
  for (let i = caret - 1; i >= lineStart; i--) {
    if (value[i] === "/") {
      slash = i;
      break;
    }
  }
  if (slash === -1 || suppressedIndices.has(slash)) return null;
  if (slash > 0 && !/\s/.test(value[slash - 1])) return null;
  const query = value.slice(slash + 1, caret);
  if (query.length > 0 && /^\s/.test(query)) return null;
  return { start: slash, caret, query };
}

export { filterPresetCommands, presetCommandNameKey };
