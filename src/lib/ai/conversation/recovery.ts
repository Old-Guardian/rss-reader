/**
 * Crash recovery and reconciliation for conversation tool approvals.
 *
 * Contract: read DB state first, then check the in-process active map; every
 * write is conditional on the state that was read so a concurrent answer
 * finishing in between is never overwritten.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { isGenerationActive } from "./active";
import {
  countToolSteps,
  isStoredToolCallPart,
  isStoredToolResultPart,
  type StoredMessagePart,
} from "./budget";

export const STALE_STREAMING_MS = 10 * 60 * 1000;

export const APPROVAL_ERROR_MESSAGES = {
  rejected:
    "The user rejected this tool call. Do not retry it or ask again for the same call; continue without it or explain briefly.",
  rejectedByNewMessage:
    "The user rejected this tool call by sending a new message. Do not retry it or ask again for the same call.",
  unknown:
    "The outcome of this action is unknown because the server was interrupted. Check whether it took effect before trying again; do not retry it automatically.",
  interrupted:
    "The approval request was interrupted. Do not retry it automatically.",
  timedOut: "Generation timed out",
} as const;

export interface ApprovalResultRowLike {
  toolCallId: string;
  toolName: string;
  status: string;
  input?: unknown;
  result?: unknown;
  error?: string | null;
}

export function findToolCallStepIndex(
  parts: unknown,
  toolCallId: string
): number | undefined {
  if (!Array.isArray(parts)) return undefined;
  for (const part of parts) {
    if (isStoredToolCallPart(part) && part.toolCallId === toolCallId) {
      return typeof part.stepIndex === "number" ? part.stepIndex : undefined;
    }
  }
  return undefined;
}

function hasResultPart(parts: unknown[], toolCallId: string): boolean {
  return parts.some(
    (p) => isStoredToolResultPart(p) && p.toolCallId === toolCallId
  );
}

function resultPartFromRow(
  row: ApprovalResultRowLike,
  stepIndex?: number
): StoredMessagePart {
  if (row.status === "done") {
    return {
      type: "tool-result",
      toolCallId: row.toolCallId,
      toolName: row.toolName,
      output: row.result === undefined ? null : row.result,
      ...(stepIndex !== undefined ? { stepIndex } : {}),
    };
  }
  if (row.status === "failed") {
    const hasResult =
      row.result &&
      typeof row.result === "object" &&
      !Array.isArray(row.result);
    return {
      type: "tool-result",
      toolCallId: row.toolCallId,
      toolName: row.toolName,
      output: hasResult
        ? row.result
        : { error: row.error || "Tool execution failed." },
      ...(stepIndex !== undefined ? { stepIndex } : {}),
    };
  }
  const fallback =
    row.status === "rejected"
      ? APPROVAL_ERROR_MESSAGES.rejected
      : row.status === "unknown"
        ? APPROVAL_ERROR_MESSAGES.unknown
        : APPROVAL_ERROR_MESSAGES.interrupted;
  return {
    type: "tool-result",
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    isError: true,
    errorText: row.error || fallback,
    ...(stepIndex !== undefined ? { stepIndex } : {}),
  };
}

export function buildRejectionResultPart(
  parts: unknown,
  toolCallId: string,
  toolName: string,
  text: string = APPROVAL_ERROR_MESSAGES.rejected
): StoredMessagePart {
  const stepIndex = findToolCallStepIndex(parts, toolCallId);
  return {
    type: "tool-result",
    toolCallId,
    toolName,
    isError: true,
    errorText: text,
    ...(stepIndex !== undefined ? { stepIndex } : {}),
  };
}

/**
 * Return `parts` with missing tool results filled in from the durable
 * approval/action records. Parts are only saved when a reply ends, so a crash
 * can lose the call itself too: an executed action then gets both back.
 */
export function appendMissingApprovalResults(
  parts: unknown,
  rows: readonly ApprovalResultRowLike[]
): { parts: unknown[]; changed: boolean } {
  const next = Array.isArray(parts) ? [...parts] : [];
  let changed = false;
  const callIds = new Set<string>();
  for (const part of next) {
    if (isStoredToolCallPart(part)) callIds.add(part.toolCallId);
  }
  const lostCallStep = countToolSteps(next);
  for (const row of rows) {
    if (!callIds.has(row.toolCallId)) {
      if (!["done", "failed", "unknown"].includes(row.status)) continue;
      next.push({
        type: "tool-call",
        toolCallId: row.toolCallId,
        toolName: row.toolName,
        input: row.input ?? {},
        stepIndex: lostCallStep,
      });
      callIds.add(row.toolCallId);
      changed = true;
    }
    if (hasResultPart(next, row.toolCallId)) continue;
    if (
      !["done", "failed", "rejected", "unknown"].includes(row.status)
    ) {
      continue;
    }
    next.push(
      resultPartFromRow(row, findToolCallStepIndex(next, row.toolCallId))
    );
    changed = true;
  }
  return { parts: next, changed };
}

interface RecoveryRow {
  id: string;
  toolCallId: string;
  toolName: string;
  status: string;
  input: unknown;
  result: unknown;
  error: string | null;
}

/**
 * Recover interrupted approval/action state for a conversation when no
 * in-process generation is active. Safe to call on every GET/chat request.
 */
export async function recoverConversation(conversationId: string): Promise<void> {
  const conv = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      id: true,
      messages: {
        // Only these can have been interrupted; polls call this often.
        where: {
          OR: [
            { status: { in: ["streaming", "awaiting_approval"] } },
            { toolApprovals: { some: { status: "executing" } } },
          ],
        },
        orderBy: { seq: "asc" },
        select: {
          id: true,
          status: true,
          parts: true,
          error: true,
          createdAt: true,
          streamingStartedAt: true,
          toolApprovals: {
            orderBy: { order: "asc" },
            select: {
              id: true,
              toolCallId: true,
              toolName: true,
              status: true,
              input: true,
              result: true,
              error: true,
            },
          },
        },
      },
    },
  });
  if (!conv) return;

  // Check the active map AFTER reading the DB snapshot; any write below is
  // conditional on the state we just read.
  if (isGenerationActive(conversationId)) return;

  const now = Date.now();
  const staleCutoff = new Date(now - STALE_STREAMING_MS);

  for (const msg of conv.messages) {
    const rows: RecoveryRow[] = msg.toolApprovals;
    const executingRows = rows.filter((r) => r.status === "executing");

    // Mark interrupted executing rows unknown (conditional on still executing).
    const unknownIds = new Set<string>();
    for (const row of executingRows) {
      try {
        const updated = await prisma.conversationToolApproval.updateMany({
          where: { id: row.id, status: "executing" },
          data: {
            status: "unknown",
            error: APPROVAL_ERROR_MESSAGES.unknown,
          },
        });
        if (updated.count === 1) {
          unknownIds.add(row.id);
        }
      } catch (err) {
        console.error("[Recovery] Failed to mark executing row unknown:", err);
      }
    }

    const effectiveRows: ApprovalResultRowLike[] = rows
      .filter((r) => r.status !== "executing" || unknownIds.has(r.id))
      .map((r) =>
        unknownIds.has(r.id)
          ? {
              ...r,
              status: "unknown",
              error: APPROVAL_ERROR_MESSAGES.unknown,
            }
          : r
      );

    const { parts: nextParts, changed: partsChanged } =
      appendMissingApprovalResults(msg.parts, effectiveRows);

    const streamingSince = msg.streamingStartedAt ?? msg.createdAt;
    const isStaleStreaming =
      msg.status === "streaming" && streamingSince.getTime() < staleCutoff.getTime();
    const pendingCount = effectiveRows.filter((r) => r.status === "pending").length;
    const awaitingNoPending =
      msg.status === "awaiting_approval" && pendingCount === 0;

    let nextStatus = msg.status;
    let nextError = msg.error;
    if (isStaleStreaming) {
      nextStatus = "error";
      nextError = APPROVAL_ERROR_MESSAGES.timedOut;
    } else if (awaitingNoPending) {
      nextStatus = "error";
      nextError = APPROVAL_ERROR_MESSAGES.interrupted;
    }

    const statusChanged = nextStatus !== msg.status;
    if (!partsChanged && !statusChanged) continue;

    const where: Prisma.ConversationMessageWhereInput = {
      id: msg.id,
      status: msg.status,
      parts: { equals: msg.parts as Prisma.InputJsonValue },
    };
    if (msg.status === "awaiting_approval" && awaitingNoPending) {
      where.toolApprovals = {
        none: { status: { in: ["pending", "executing"] } },
      };
    }
    if (msg.status === "streaming" && isStaleStreaming) {
      where.OR = [
        { streamingStartedAt: { lt: staleCutoff } },
        { streamingStartedAt: null, createdAt: { lt: staleCutoff } },
      ];
    }

    const data: Prisma.ConversationMessageUpdateManyMutationInput = {};
    if (partsChanged) {
      data.parts = nextParts as Prisma.InputJsonValue;
    }
    if (statusChanged) {
      data.status = nextStatus;
      data.error = nextError;
      data.streamingStartedAt = null;
    }

    try {
      await prisma.conversationMessage.updateMany({ where, data });
    } catch (err) {
      console.error("[Recovery] Failed to update message:", err);
    }
  }
}
