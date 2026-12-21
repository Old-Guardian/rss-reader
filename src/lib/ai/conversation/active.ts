/**
 * In-process registry of active assistant generations keyed by conversationId (I5).
 *
 * Known limitation: in a multi-instance deployment, a stop request may land on
 * a different process than the active stream. Replace with Redis pub/sub when
 * horizontal scaling is needed.
 */

const globalForActive = globalThis as unknown as {
  __feed2040ActiveConversations?: Map<string, AbortController>;
};

const activeMap: Map<string, AbortController> =
  globalForActive.__feed2040ActiveConversations ??
  new Map<string, AbortController>();

globalForActive.__feed2040ActiveConversations = activeMap;

export function isGenerationActive(conversationId: string): boolean {
  return activeMap.has(conversationId);
}

/**
 * Atomically register an AbortController for a conversation.
 * Returns null if another generation is already running for this conversation.
 */
export function registerActiveGeneration(
  conversationId: string
): AbortController | null {
  if (activeMap.has(conversationId)) return null;
  const controller = new AbortController();
  activeMap.set(conversationId, controller);
  return controller;
}

/**
 * Unregister only if the stored controller matches (guards against stale cleanup).
 */
export function unregisterActiveGeneration(
  conversationId: string,
  controller: AbortController
): void {
  if (activeMap.get(conversationId) === controller) {
    activeMap.delete(conversationId);
  }
}

/**
 * Abort the active generation for a conversation, if any.
 */
export function abortActiveGeneration(conversationId: string): boolean {
  const controller = activeMap.get(conversationId);
  if (!controller) return false;
  controller.abort(new Error("Stopped by user"));
  return true;
}
