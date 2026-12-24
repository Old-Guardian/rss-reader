import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withRegistryLock } from "@/lib/ai/legacy-migration";
import {
  BUILT_IN_PRESET_COMMANDS,
  PRESET_COMMAND_MAX_PER_USER,
  PRESET_COMMAND_NAME_MAX,
  PRESET_COMMAND_PROMPT_MAX,
  normalizePresetCommandName,
  presetCommandNameKey,
} from "./preset-commands-shared";

export interface SerializedPresetCommand {
  id: string;
  name: string;
  nameKey: string;
  prompt: string;
  position: number;
}

export class PresetCommandLimitError extends Error {
  constructor() {
    super(
      `You can have at most ${PRESET_COMMAND_MAX_PER_USER} preset commands.`
    );
    this.name = "PresetCommandLimitError";
  }
}

export class PresetCommandDuplicateError extends Error {
  constructor(commandName: string) {
    super(`A command named "${commandName}" already exists.`);
    this.name = "PresetCommandDuplicateError";
  }
}

function isP2002(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "P2002";
}

export const presetCommandNameSchema = z
  .string()
  .transform((value) => normalizePresetCommandName(value))
  .superRefine((name, ctx) => {
    if (!name) {
      ctx.addIssue({ code: "custom", message: "Name is required" });
      return;
    }
    if (name.includes("/")) {
      ctx.addIssue({
        code: "custom",
        message: "Name cannot contain /",
      });
    }
    if (name.length > PRESET_COMMAND_NAME_MAX) {
      ctx.addIssue({
        code: "custom",
        message: `Name must be at most ${PRESET_COMMAND_NAME_MAX} characters`,
      });
    }
  });

export const presetCommandPromptSchema = z
  .string()
  .trim()
  .min(1, "Prompt is required")
  .max(
    PRESET_COMMAND_PROMPT_MAX,
    `Prompt must be at most ${PRESET_COMMAND_PROMPT_MAX} characters`
  );

export const createPresetCommandSchema = z.object({
  name: presetCommandNameSchema,
  prompt: presetCommandPromptSchema,
});

export const updatePresetCommandSchema = z
  .object({
    name: presetCommandNameSchema.optional(),
    prompt: presetCommandPromptSchema.optional(),
  })
  .refine((value) => value.name !== undefined || value.prompt !== undefined, {
    message: "Nothing to update",
  });

export function serializePresetCommand(row: {
  id: string;
  name: string;
  nameKey: string;
  prompt: string;
  position: number;
}): SerializedPresetCommand {
  return {
    id: row.id,
    name: row.name,
    nameKey: row.nameKey,
    prompt: row.prompt,
    position: row.position,
  };
}

async function readCommands(
  client: Pick<Prisma.TransactionClient, "presetCommand">,
  userId: string
): Promise<SerializedPresetCommand[]> {
  const rows = await client.presetCommand.findMany({
    where: { userId },
    orderBy: [{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map(serializePresetCommand);
}

/**
 * Seed the built-in commands at most once per user. Safe under concurrent
 * first requests because the marker is re-checked under the user row lock.
 */
export async function ensurePresetCommands(userId: string): Promise<void> {
  const fast = await prisma.user.findUnique({
    where: { id: userId },
    select: { presetCommandsSeededAt: true },
  });
  if (fast?.presetCommandsSeededAt) return;

  await withRegistryLock(userId, async (tx) => {
    const current = await tx.user.findUnique({
      where: { id: userId },
      select: { presetCommandsSeededAt: true },
    });
    if (!current || current.presetCommandsSeededAt) return;

    const aggregate = await tx.presetCommand.aggregate({
      where: { userId },
      _max: { position: true },
    });
    const start = (aggregate._max.position ?? -1) + 1;
    await tx.presetCommand.createMany({
      data: BUILT_IN_PRESET_COMMANDS.map((command, index) => ({
        userId,
        name: command.name,
        nameKey: presetCommandNameKey(command.name),
        prompt: command.prompt,
        position: start + index,
      })),
      skipDuplicates: true,
    });
    await tx.user.update({
      where: { id: userId },
      data: { presetCommandsSeededAt: new Date() },
    });
  });
}

export async function listPresetCommands(
  userId: string
): Promise<SerializedPresetCommand[]> {
  await ensurePresetCommands(userId);
  return readCommands(prisma, userId);
}

export async function createPresetCommand(
  userId: string,
  input: z.infer<typeof createPresetCommandSchema>
): Promise<SerializedPresetCommand> {
  await ensurePresetCommands(userId);
  try {
    return await withRegistryLock(userId, async (tx) => {
      const count = await tx.presetCommand.count({ where: { userId } });
      if (count >= PRESET_COMMAND_MAX_PER_USER) {
        throw new PresetCommandLimitError();
      }
      const aggregate = await tx.presetCommand.aggregate({
        where: { userId },
        _max: { position: true },
      });
      const position = (aggregate._max.position ?? -1) + 1;
      const created = await tx.presetCommand.create({
        data: {
          userId,
          name: input.name,
          nameKey: presetCommandNameKey(input.name),
          prompt: input.prompt,
          position,
        },
      });
      return serializePresetCommand(created);
    });
  } catch (error) {
    if (error instanceof PresetCommandLimitError) throw error;
    if (isP2002(error)) throw new PresetCommandDuplicateError(input.name);
    throw error;
  }
}

/** Ownership must have been checked by the caller before calling this. */
export async function updatePresetCommand(
  userId: string,
  id: string,
  input: z.infer<typeof updatePresetCommandSchema>
): Promise<SerializedPresetCommand | null> {
  try {
    return await withRegistryLock(userId, async (tx) => {
      const existing = await tx.presetCommand.findFirst({
        where: { id, userId },
        select: { id: true, name: true },
      });
      if (!existing) return null;

      const data: Prisma.PresetCommandUpdateInput = {};
      if (input.name !== undefined) {
        data.name = input.name;
        data.nameKey = presetCommandNameKey(input.name);
      }
      if (input.prompt !== undefined) {
        data.prompt = input.prompt;
      }
      const updated = await tx.presetCommand.update({
        where: { id: existing.id },
        data,
      });
      return serializePresetCommand(updated);
    });
  } catch (error) {
    if (isP2002(error)) {
      throw new PresetCommandDuplicateError(input.name ?? "");
    }
    throw error;
  }
}

/** Ownership must have been checked by the caller before calling this. */
export async function deletePresetCommand(
  userId: string,
  id: string
): Promise<boolean> {
  return withRegistryLock(userId, async (tx) => {
    const existing = await tx.presetCommand.findFirst({
      where: { id, userId },
      select: { id: true },
    });
    if (!existing) return false;
    await tx.presetCommand.delete({ where: { id: existing.id } });
    return true;
  });
}

/**
 * Non-destructive restore: only adds built-in names that are currently absent
 * (normalized comparison). Existing commands with the same name are untouched.
 */
export async function restoreBuiltInPresetCommands(userId: string): Promise<{
  commands: SerializedPresetCommand[];
  restored: number;
}> {
  await ensurePresetCommands(userId);
  return withRegistryLock(userId, async (tx) => {
    const rows = await tx.presetCommand.findMany({
      where: { userId },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    const existingKeys = new Set(rows.map((row) => row.nameKey));
    const missing = BUILT_IN_PRESET_COMMANDS.filter(
      (command) => !existingKeys.has(presetCommandNameKey(command.name))
    );
    if (missing.length === 0) {
      return { commands: rows.map(serializePresetCommand), restored: 0 };
    }
    if (rows.length + missing.length > PRESET_COMMAND_MAX_PER_USER) {
      throw new PresetCommandLimitError();
    }
    const maxPosition = rows.reduce(
      (max, row) => Math.max(max, row.position),
      -1
    );
    await tx.presetCommand.createMany({
      data: missing.map((command, index) => ({
        userId,
        name: command.name,
        nameKey: presetCommandNameKey(command.name),
        prompt: command.prompt,
        position: maxPosition + 1 + index,
      })),
    });
    const commands = await readCommands(tx, userId);
    return { commands, restored: missing.length };
  });
}
