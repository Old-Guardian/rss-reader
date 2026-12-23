/**
 * In-process registry of active assistant generations keyed by conversationId (I5).
 *
 * Known limitation: in a multi-instance deployment, a stop request may land on
 * a different process than the active stream. Replace with Redis pub/sub when
 * horizontal scaling is needed.
 */

const globalForActive = globalThis as unknown as {
  __feed2040ActiveConversations?: Map<string, ActiveGenerationEntry>;
};

interface ActiveGenerationEntry {
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
}

const activeMap: Map<string, ActiveGenerationEntry> =
  globalForActive.__feed2040ActiveConversations ??
  new Map<string, ActiveGenerationEntry>();

globalForActive.__feed2040ActiveConversations = activeMap;

export function isGenerationActive(conversationId: string): boolean {
  return activeMap.has(conversationId);
}

/**
 * Atomically register an AbortController for a conversation.
 * Returns null if another generation is already running for this conversation.
 * `done` resolves when unregisterActiveGeneration runs after persistence.
 */
export function registerActiveGeneration(
  conversationId: string
): AbortController | null {
  if (activeMap.has(conversationId)) return null;
  const controller = new AbortController();
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  activeMap.set(conversationId, { controller, done, resolveDone });
  return controller;
}

/**
 * Unregister only if the stored controller matches (guards against stale cleanup).
 * Resolves the entry's completion promise so a pending stop request can return
 * once the aborted generation has persisted its partial output.
 */
export function unregisterActiveGeneration(
  conversationId: string,
  controller: AbortController
): void {
  const entry = activeMap.get(conversationId);
  if (entry?.controller !== controller) return;
  activeMap.delete(conversationId);
  entry.resolveDone();
}

/**
 * Abort the active generation for a conversation, if any.
 */
export function abortActiveGeneration(conversationId: string): boolean {
  const entry = activeMap.get(conversationId);
  if (!entry) return false;
  entry.controller.abort(new Error("Stopped by user"));
  return true;
}

/**
 * Abort the active generation and wait until it has persisted (capped by
 * timeoutMs). Returns false when no generation is active.
 */
export async function stopActiveGeneration(
  conversationId: string,
  timeoutMs = 5000
): Promise<boolean> {
  const entry = activeMap.get(conversationId);
  if (!entry) return false;
  entry.controller.abort(new Error("Stopped by user"));

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      entry.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return true;
}
