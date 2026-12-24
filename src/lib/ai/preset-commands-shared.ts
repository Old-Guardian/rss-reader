/** Client-safe constants and pure helpers for preset commands. */

export const PRESET_COMMAND_NAME_MAX = 40;
export const PRESET_COMMAND_PROMPT_MAX = 4000;
export const PRESET_COMMAND_MAX_PER_USER = 50;
export const BLANK_PAGE_COMMAND_COUNT = 6;

export interface BuiltInPresetCommand {
  name: string;
  prompt: string;
}

/**
 * The default commands seeded once per user. They are ordinary rows: editing
 * or deleting them never brings them back except through Restore built-in
 * commands.
 */
export const BUILT_IN_PRESET_COMMANDS: readonly BuiltInPresetCommand[] = [
  { name: "Key points", prompt: "What are the key points of this article?" },
  { name: "Simplify", prompt: "Explain this article in simple terms." },
  { name: "Why it matters", prompt: "Why does this matter and who is affected?" },
];

/** Canonical identity for a command name: NFC, collapsed whitespace, lower case. */
export function presetCommandNameKey(name: string): string {
  return name
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** Normalize the display name: single line, collapsed whitespace. */
export function normalizePresetCommandName(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ");
}

interface FilterableCommand {
  name: string;
  nameKey?: string;
}

function commandKey(command: FilterableCommand): string {
  return command.nameKey ?? presetCommandNameKey(command.name);
}

/**
 * Local filter + ranking: exact name prefix, then a word prefix, then substring.
 * An empty query returns every command in its original order.
 */
export function filterPresetCommands<T extends FilterableCommand>(
  commands: readonly T[],
  query: string
): T[] {
  const key = presetCommandNameKey(query);
  if (!key) return [...commands];

  const ranked: Array<{ command: T; rank: number; index: number }> = [];
  commands.forEach((command, index) => {
    const candidate = commandKey(command);
    const at = candidate.indexOf(key);
    if (at === -1) return;
    let rank = 2;
    if (at === 0) rank = 0;
    else if (candidate[at - 1] === " ") rank = 1;
    ranked.push({ command, rank, index });
  });

  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((entry) => entry.command);
}
