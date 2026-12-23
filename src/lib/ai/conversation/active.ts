/**
 * In-process registry of active assistant generations and compactions keyed by
 * conversationId (I5).
 *
 * Known limitation: in a multi-instance deployment, a stop request may land on
 * a different process than the active stream or compaction. Replace with Redis
 * pub/sub when horizontal scaling is needed.
 */

export type ActivePhase = "compacting" | "generating";

export interface PendingArticleRef {
  id: string;
  title: string;
  url: string | null;
  sourceName: string | null;
  estimatedTokens: number;
}

export interface PendingChatRequest {
  action: "send" | "edit" | "regenerate";
  targetMessageId: string | null;
  text: string;
  attachArticles: PendingArticleRef[];
  keepContextItemIds: string[];
}

export interface ConversationActivity {
  phase: ActivePhase;
  pending: PendingChatRequest | null;
}

export interface StopGenerationResult {
  stopped: boolean;
  cancelled: boolean;
  pending: PendingChatRequest | null;
}

const globalForActive = globalThis as unknown as {
  __feed2040ActiveConversations?: Map<string, ActiveGenerationEntry>;
};

interface ActiveGenerationEntry {
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
  phase: ActivePhase;
  pending: PendingChatRequest | null;
  cancelled: boolean;
}

const activeMap: Map<string, ActiveGenerationEntry> =
  globalForActive.__feed2040ActiveConversations ??
  new Map<string, ActiveGenerationEntry>();

globalForActive.__feed2040ActiveConversations = activeMap;

export function isGenerationActive(conversationId: string): boolean {
  return activeMap.has(conversationId);
}

export function getActiveConversationActivity(
  conversationId: string
): ConversationActivity | null {
  const entry = activeMap.get(conversationId);
  if (!entry) return null;
  return {
    phase: entry.phase,
    pending: entry.pending,
  };
}

/**
 * Atomically register an AbortController for a conversation.
 * Returns null if another generation or compaction is already running.
 * `done` resolves when unregisterActiveGeneration runs after persistence.
 */
export function registerActiveGeneration(
  conversationId: string,
  options?: {
    phase?: ActivePhase;
    pending?: PendingChatRequest | null;
  }
): AbortController | null {
  if (activeMap.has(conversationId)) return null;
  const controller = new AbortController();
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  activeMap.set(conversationId, {
    controller,
    done,
    resolveDone,
    phase: options?.phase ?? "generating",
    pending: options?.pending ?? null,
    cancelled: false,
  });
  return controller;
}

/**
 * Transition an active entry into the "compacting" phase and record its pending
 * request. Returns false if the controller was already aborted (caller should
 * cancel without writing anything).
 */
export function beginActiveCompaction(
  conversationId: string,
  controller: AbortController,
  pending: PendingChatRequest | null
): boolean {
  const entry = activeMap.get(conversationId);
  if (entry?.controller !== controller) return false;
  entry.pending = pending;
  if (controller.signal.aborted) {
    entry.cancelled = true;
    return false;
  }
  entry.phase = "compacting";
  return true;
}

/**
 * Synchronously finish the compacting phase right before the DB transaction.
 * Returns false if the request was stopped during compaction (caller must
 * abort cleanly without writing or discarding anything).
 */
export function finishActiveCompaction(
  conversationId: string,
  controller: AbortController
): boolean {
  const entry = activeMap.get(conversationId);
  if (entry?.controller !== controller) return false;
  if (controller.signal.aborted || entry.cancelled) {
    entry.cancelled = true;
    return false;
  }
  entry.phase = "generating";
  entry.pending = null;
  return true;
}

/**
 * Mark an active manual compaction as cancelled if it was aborted.
 */
export function markActiveCompactionCancelled(
  conversationId: string,
  controller: AbortController
): void {
  const entry = activeMap.get(conversationId);
  if (entry?.controller !== controller) return;
  entry.cancelled = true;
}

/**
 * Unregister only if the stored controller matches (guards against stale cleanup).
 * Resolves the entry's completion promise so a pending stop request can return
 * once the aborted generation or compaction has settled.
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
 * Abort the active generation or compaction for a conversation, if any.
 */
export function abortActiveGeneration(conversationId: string): boolean {
  const entry = activeMap.get(conversationId);
  if (!entry) return false;
  if (entry.phase === "compacting") {
    entry.cancelled = true;
  }
  entry.controller.abort(new Error("Stopped by user"));
  return true;
}

/**
 * Abort the active generation or compaction and wait until it has settled
 * (capped by timeoutMs). Returns `cancelled: true` (plus the pending request)
 * when a stop cancelled the send during compaction before anything was written.
 */
export async function stopActiveGeneration(
  conversationId: string,
  timeoutMs = 5000
): Promise<StopGenerationResult> {
  const entry = activeMap.get(conversationId);
  if (!entry) {
    return { stopped: false, cancelled: false, pending: null };
  }
  if (entry.phase === "compacting") {
    entry.cancelled = true;
  }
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

  return {
    stopped: true,
    cancelled: entry.cancelled,
    pending: entry.cancelled ? entry.pending : null,
  };
}
