/**
 * Starts/continues one assistant reply stream: tool loop, tool approval
 * gating, UI message stream conversion, and persistence (including pending
 * approval rows, auto-action reconciliation, and continuation of the same
 * assistant message).
 */
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  isStepCount,
  streamText,
  toUIMessageStream,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
  type UIMessageChunk,
} from "ai";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { ResolvedTaskModel } from "@/lib/ai/registry";
import { estimateModelMessagesTokens } from "./prompt";
import {
  generateConversationTitle,
  setFallbackConversationTitle,
} from "./title";
import { unregisterActiveGeneration } from "./active";
import {
  MAX_TOOL_STEPS,
  type StoredMessagePart,
  type StoredProviderMetadata,
} from "./budget";
import {
  MIN_READ_ARTICLE_TOKENS,
  createStepToolBudget,
  safeToolError,
} from "@/lib/ai/tools/helpers";
import { buildToolSet, isKnownTool } from "@/lib/ai/tools/registry";
import { decideToolCall } from "@/lib/ai/tools/approvals";
import { createToolContext, type ToolContext } from "@/lib/ai/tools/types";
import { appendMissingApprovalResults } from "./recovery";
import { PLAN_TOOL_NAMESPACE } from "@/lib/ai/chatgpt-plan/config";

const TOOL_SCHEMA_TOKENS = 1_000;

export interface ExistingReplyState {
  parts: unknown[];
  inputTokens: number | null;
  lastStepInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  toolStepLimitReached: boolean;
  budgetLimitReached: boolean;
  omittedTurns: number;
  truncatedItemIds: string[];
}

export interface StartAssistantReplyOptions {
  userId: string;
  conversationId: string;
  assistantMessageId: string;
  resolved: ResolvedTaskModel;
  instructions: string;
  messages: ModelMessage[];
  maxOutputTokens: number;
  compactionThreshold: number;
  /** Effective tool use: model supports tools AND the agent has at least one. */
  toolsEnabled: boolean;
  /** Whether the selected model supports tools at all (for continuation trap). */
  modelSupportsTools: boolean;
  /** Effective agent tool allow list (known names only). */
  allowedToolNames: string[];
  controller: AbortController;
  isFirstTurn: boolean;
  titleUserText: string;
  priorToolSteps: number;
  seenToolCallIds: Set<string>;
  omittedTurns?: number;
  truncatedItemIds?: string[];
  existing?: ExistingReplyState;
  /** UI chunks emitted before the model stream (approved/rejected results). */
  initialUiChunks?: UIMessageChunk[];
}

function mergeMetadata(
  existing: StoredProviderMetadata | undefined,
  incoming: unknown
): StoredProviderMetadata | undefined {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    return existing;
  }
  let sanitized: StoredProviderMetadata | null = null;
  try {
    sanitized = JSON.parse(JSON.stringify(incoming)) as StoredProviderMetadata;
  } catch {
    return existing;
  }
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return existing;
  }
  const merged: StoredProviderMetadata = existing ? { ...existing } : {};
  for (const [providerKey, val] of Object.entries(sanitized)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      merged[providerKey] = {
        ...(merged[providerKey] ?? {}),
        ...(val as Record<string, unknown>),
      };
    }
  }
  return Object.keys(merged).length > 0 ? merged : existing;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function addNullableNumbers(
  a: number | null,
  b: number | null | undefined
): number | null {
  if (typeof b !== "number") return a;
  return (a ?? 0) + b;
}

function cloneParts(parts: unknown[] | undefined): StoredMessagePart[] {
  if (!Array.isArray(parts)) return [];
  try {
    return JSON.parse(JSON.stringify(parts)) as StoredMessagePart[];
  } catch {
    return [];
  }
}

interface PersistedAccumulator {
  parts: StoredMessagePart[];
  inputTokens: number | null;
  lastStepInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  sawAbort: boolean;
  errorMessage: string | null;
}

function collectToolNamesFromMessages(messages: ModelMessage[]): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (
        (p.type === "tool-call" || p.type === "tool-result") &&
        typeof p.toolName === "string"
      ) {
        names.add(p.toolName);
      }
    }
  }
  return [...names];
}

export function startAssistantReply(
  opts: StartAssistantReplyOptions
): Response {
  const { controller, resolved, existing } = opts;
  const loopState = {
    toolStepLimitReached: existing?.toolStepLimitReached ?? false,
    budgetLimitReached: existing?.budgetLimitReached ?? false,
  };
  const stepBudget = createStepToolBudget(opts.compactionThreshold);
  const allowedToolNames = new Set(opts.allowedToolNames);
  const toolContext: ToolContext = createToolContext({
    userId: opts.userId,
    conversationId: opts.conversationId,
    assistantMessageId: opts.assistantMessageId,
    compactionThreshold: opts.compactionThreshold,
    stepBudget,
    allowedToolNames,
    priorCallCount: opts.seenToolCallIds.size,
  });

  let tools: ToolSet | undefined;
  let forceToolChoiceNone = false;
  const planNamespace =
    resolved.effectiveKind === "chatgpt-plan"
      ? PLAN_TOOL_NAMESPACE
      : undefined;
  if (opts.toolsEnabled) {
    tools = buildToolSet(toolContext, {
      allowedNames: allowedToolNames,
      ...(planNamespace ? { namespace: planNamespace } : {}),
    });
  } else if (opts.modelSupportsTools) {
    // A continuation can carry tool calls/results from the reply being resumed
    // even though the agent now has no tools. Keep just the definitions the
    // history references (Anthropic rejects tool_result without tools) and
    // forbid any new calls.
    const needed = collectToolNamesFromMessages(opts.messages).filter(
      (name) => isKnownTool(name)
    );
    if (needed.length > 0) {
      tools = buildToolSet(toolContext, {
        allowedNames: new Set(needed),
        ...(planNamespace ? { namespace: planNamespace } : {}),
      });
      forceToolChoiceNone = true;
    }
  }

  const result = streamText({
    model: resolved.model,
    instructions: opts.instructions,
    messages: opts.messages,
    maxOutputTokens: opts.maxOutputTokens,
    abortSignal: controller.signal,
    ...(forceToolChoiceNone ? { toolChoice: "none" as const } : {}),
    ...(tools
      ? {
          tools,
          toolApproval: async ({
            toolCall,
          }: {
            toolCall: {
              toolCallId: string;
              toolName: string;
              input: unknown;
              dynamic?: boolean;
            };
          }) => {
            const decision = await decideToolCall({
              userId: opts.userId,
              conversationId: opts.conversationId,
              toolName: toolCall.toolName,
              toolCallId: toolCall.toolCallId,
              input: toolCall.input,
              seenToolCallIds: opts.seenToolCallIds,
              allowedToolNames,
            });
            toolContext.callDecisions.set(toolCall.toolCallId, decision);
            return decision.kind === "pending"
              ? ("user-approval" as const)
              : ("not-applicable" as const);
          },
          stopWhen: isStepCount(
            Math.max(1, MAX_TOOL_STEPS - opts.priorToolSteps + 1)
          ),
          prepareStep: async ({
            stepNumber,
            messages: stepMessages,
          }: {
            stepNumber: number;
            messages: ModelMessage[];
          }) => {
            const totalStepIndex = opts.priorToolSteps + stepNumber;
            if (totalStepIndex >= MAX_TOOL_STEPS) {
              loopState.toolStepLimitReached = true;
              return {
                toolChoice: "none" as const,
                messages: [
                  ...stepMessages,
                  {
                    role: "user" as const,
                    content: `You have reached the tool step limit (${MAX_TOOL_STEPS} steps). Do not call any more tools. Summarize your progress and answer with the information gathered so far.`,
                  },
                ],
              };
            }

            const estimatedStepTokens = estimateModelMessagesTokens(
              opts.instructions,
              stepMessages
            );
            const remainingBudget =
              opts.compactionThreshold - estimatedStepTokens - TOOL_SCHEMA_TOKENS;
            if (remainingBudget < MIN_READ_ARTICLE_TOKENS) {
              loopState.budgetLimitReached = true;
              return {
                toolChoice: "none" as const,
                messages: [
                  ...stepMessages,
                  {
                    role: "user" as const,
                    content:
                      "The conversation has reached its context budget limit. Do not call any more tools. Answer the user using the information gathered so far.",
                  },
                ],
              };
            }

            stepBudget.reset(remainingBudget);
            return {};
          },
        }
      : {}),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...(resolved.providerOptions ? { providerOptions: resolved.providerOptions as any } : {}),
  });

  // Server-side persistence tee: runs independently of the client connection.
  void consumeAndPersist({
    stream: result.stream,
    userId: opts.userId,
    conversationId: opts.conversationId,
    assistantMessageId: opts.assistantMessageId,
    userText: opts.titleUserText,
    isFirstTurn: opts.isFirstTurn,
    controller,
    loopState,
    priorToolSteps: opts.priorToolSteps,
    toolContext,
    existing,
  }).catch((err) => {
    console.error("[Chat] Failed to persist assistant message:", err);
    unregisterActiveGeneration(opts.conversationId, controller);
  });

  let lastStepInputTokens: number | null = existing?.lastStepInputTokens ?? null;
  const preservedOmittedTurns = existing?.omittedTurns ?? opts.omittedTurns ?? 0;
  const preservedTruncatedItemIds =
    existing?.truncatedItemIds ?? opts.truncatedItemIds ?? [];
  const uiStream = toUIMessageStream({
    stream: result.stream,
    sendReasoning: true,
    generateMessageId: () => opts.assistantMessageId,
    messageMetadata: ({ part }) => {
      if (part.type === "start") {
        return {
          modelId: resolved.record.id,
          modelLabel: resolved.label,
          effort: resolved.effort,
          omittedTurns: preservedOmittedTurns,
          truncatedItemIds: preservedTruncatedItemIds,
        };
      }
      if (part.type === "finish-step") {
        if (typeof part.usage?.inputTokens === "number") {
          lastStepInputTokens = part.usage.inputTokens;
        }
        return undefined;
      }
      if (part.type === "finish") {
        const segInput = part.totalUsage?.inputTokens ?? null;
        const segOutput = part.totalUsage?.outputTokens ?? null;
        const segReasoning =
          part.totalUsage?.outputTokenDetails?.reasoningTokens ?? null;
        const inputTokens = addNullableNumbers(existing?.inputTokens ?? null, segInput);
        const outputTokens = addNullableNumbers(
          existing?.outputTokens ?? null,
          segOutput
        );
        const reasoningTokens = addNullableNumbers(
          existing?.reasoningTokens ?? null,
          segReasoning
        );
        return {
          modelId: resolved.record.id,
          modelLabel: resolved.label,
          effort: resolved.effort,
          omittedTurns: preservedOmittedTurns,
          truncatedItemIds: preservedTruncatedItemIds,
          inputTokens,
          lastStepInputTokens:
            lastStepInputTokens ?? inputTokens ?? null,
          outputTokens,
          reasoningTokens,
          toolStepLimitReached: loopState.toolStepLimitReached,
          budgetLimitReached: loopState.budgetLimitReached,
          ...(part.stoppedBy === "approval"
            ? { status: "awaiting_approval" as const }
            : {}),
        };
      }
      return undefined;
    },
  });

  if (opts.initialUiChunks && opts.initialUiChunks.length > 0) {
    const initialChunks = opts.initialUiChunks;
    const merged = createUIMessageStream({
      execute: async ({ writer }) => {
        for (const chunk of initialChunks) writer.write(chunk);
        writer.merge(uiStream);
      },
    });
    return createUIMessageStreamResponse({ stream: merged });
  }

  return createUIMessageStreamResponse({ stream: uiStream });
}

async function consumeAndPersist(opts: {
  stream: ReadableStream<TextStreamPart<ToolSet>>;
  userId: string;
  conversationId: string;
  assistantMessageId: string;
  userText: string;
  isFirstTurn: boolean;
  controller: AbortController;
  loopState: { toolStepLimitReached: boolean; budgetLimitReached: boolean };
  priorToolSteps: number;
  toolContext: ToolContext;
  existing?: ExistingReplyState;
}): Promise<void> {
  const acc: PersistedAccumulator = {
    parts: cloneParts(opts.existing?.parts),
    inputTokens: opts.existing?.inputTokens ?? null,
    lastStepInputTokens: opts.existing?.lastStepInputTokens ?? null,
    outputTokens: opts.existing?.outputTokens ?? null,
    reasoningTokens: opts.existing?.reasoningTokens ?? null,
    sawAbort: false,
    errorMessage: null,
  };

  let activeReasoningIndex = -1;
  let activeTextIndex = -1;
  let currentToolStepIndex = opts.priorToolSteps;
  let sawToolCallInStep = false;
  const seenToolResultIds = new Set<string>();
  const existingResultIds = new Set<string>();
  for (const part of acc.parts) {
    if (
      part &&
      (part as { type?: string }).type === "tool-result" &&
      typeof (part as { toolCallId?: unknown }).toolCallId === "string"
    ) {
      existingResultIds.add((part as { toolCallId: string }).toolCallId);
    }
  }
  const toolStepByCallId = new Map<string, number>();
  for (const part of acc.parts) {
    if (
      part &&
      (part as { type?: string }).type === "tool-call" &&
      typeof (part as { stepIndex?: unknown }).stepIndex === "number" &&
      typeof (part as { toolCallId?: unknown }).toolCallId === "string"
    ) {
      toolStepByCallId.set(
        (part as { toolCallId: string }).toolCallId,
        (part as { stepIndex: number }).stepIndex
      );
    }
  }

  const reader = opts.stream.getReader();
  try {
    while (true) {
      const { done, value: part } = await reader.read();
      if (done) break;

      if (part.type === "reasoning-start") {
        const meta = mergeMetadata(undefined, part.providerMetadata);
        activeReasoningIndex =
          acc.parts.push({
            type: "reasoning",
            text: "",
            stepIndex: currentToolStepIndex,
            ...(meta ? { providerMetadata: meta } : {}),
          }) - 1;
      } else if (part.type === "reasoning-delta") {
        if (activeReasoningIndex < 0) {
          activeReasoningIndex =
            acc.parts.push({
              type: "reasoning",
              text: "",
              stepIndex: currentToolStepIndex,
            }) - 1;
        }
        const target = acc.parts[activeReasoningIndex];
        if (target && target.type === "reasoning") {
          target.text += part.text;
          const meta = mergeMetadata(
            target.providerMetadata,
            part.providerMetadata
          );
          if (meta) target.providerMetadata = meta;
        }
      } else if (part.type === "reasoning-end") {
        if (activeReasoningIndex >= 0) {
          const target = acc.parts[activeReasoningIndex];
          if (target && target.type === "reasoning") {
            const meta = mergeMetadata(
              target.providerMetadata,
              part.providerMetadata
            );
            if (meta) target.providerMetadata = meta;
          }
        }
        activeReasoningIndex = -1;
      } else if (part.type === "text-start") {
        const meta = mergeMetadata(undefined, part.providerMetadata);
        activeTextIndex =
          acc.parts.push({
            type: "text",
            text: "",
            stepIndex: currentToolStepIndex,
            ...(meta ? { providerMetadata: meta } : {}),
          }) - 1;
      } else if (part.type === "text-delta") {
        if (activeTextIndex < 0) {
          activeTextIndex =
            acc.parts.push({
              type: "text",
              text: "",
              stepIndex: currentToolStepIndex,
            }) - 1;
        }
        const target = acc.parts[activeTextIndex];
        if (target && target.type === "text") {
          target.text += part.text;
          const meta = mergeMetadata(
            target.providerMetadata,
            part.providerMetadata
          );
          if (meta) target.providerMetadata = meta;
        }
      } else if (part.type === "text-end") {
        if (activeTextIndex >= 0) {
          const target = acc.parts[activeTextIndex];
          if (target && target.type === "text") {
            const meta = mergeMetadata(
              target.providerMetadata,
              part.providerMetadata
            );
            if (meta) target.providerMetadata = meta;
          }
        }
        activeTextIndex = -1;
      } else if (part.type === "tool-call") {
        sawToolCallInStep = true;
        const toolCallId = part.toolCallId;
        const toolName = part.toolName;
        if (!toolCallId || !toolName) continue;
        toolStepByCallId.set(toolCallId, currentToolStepIndex);
        const meta = mergeMetadata(undefined, part.providerMetadata);
        acc.parts.push({
          type: "tool-call",
          toolCallId,
          toolName,
          input: sanitizeJsonValue(part.input),
          stepIndex: currentToolStepIndex,
          ...(meta ? { providerMetadata: meta } : {}),
        });
      } else if (part.type === "tool-result") {
        const toolCallId = part.toolCallId;
        const toolName = part.toolName;
        if (!toolCallId || !toolName) continue;
        if (
          !seenToolResultIds.has(toolCallId) &&
          !existingResultIds.has(toolCallId)
        ) {
          seenToolResultIds.add(toolCallId);
          const meta = mergeMetadata(undefined, part.providerMetadata);
          acc.parts.push({
            type: "tool-result",
            toolCallId,
            toolName,
            output: sanitizeJsonValue(part.output),
            stepIndex:
              toolStepByCallId.get(toolCallId) ?? currentToolStepIndex,
            ...(meta ? { providerMetadata: meta } : {}),
          });
        }
      } else if (part.type === "tool-error") {
        const toolCallId = part.toolCallId;
        const toolName = part.toolName;
        if (!toolCallId || !toolName) continue;
        if (
          !seenToolResultIds.has(toolCallId) &&
          !existingResultIds.has(toolCallId)
        ) {
          seenToolResultIds.add(toolCallId);
          acc.parts.push({
            type: "tool-result",
            toolCallId,
            toolName,
            isError: true,
            errorText: safeToolError(part.error, "Tool execution failed."),
            stepIndex:
              toolStepByCallId.get(toolCallId) ?? currentToolStepIndex,
          });
        }
      } else if (part.type === "finish-step") {
        if (typeof part.usage?.inputTokens === "number") {
          acc.lastStepInputTokens = part.usage.inputTokens;
        }
        if (sawToolCallInStep) {
          currentToolStepIndex++;
          sawToolCallInStep = false;
        }
      } else if (part.type === "finish") {
        const segInput = part.totalUsage?.inputTokens ?? null;
        const segOutput = part.totalUsage?.outputTokens ?? null;
        const segReasoning =
          part.totalUsage?.outputTokenDetails?.reasoningTokens ?? null;
        if (segInput != null) {
          acc.inputTokens = addNullableNumbers(acc.inputTokens, segInput);
        }
        if (segOutput != null) {
          acc.outputTokens = addNullableNumbers(acc.outputTokens, segOutput);
        }
        if (segReasoning != null) {
          acc.reasoningTokens = addNullableNumbers(
            acc.reasoningTokens,
            segReasoning
          );
        }
      } else if (part.type === "abort") {
        acc.sawAbort = true;
      } else if (part.type === "error") {
        acc.errorMessage =
          part.error instanceof Error
            ? part.error.message
            : String(part.error || "Generation failed");
      }
      // tool-approval-request / tool-approval-response are derived state: the
      // durable row is written from toolContext.callDecisions on normal stop.
    }
  } catch (err) {
    if (opts.controller.signal.aborted) {
      acc.sawAbort = true;
    } else {
      acc.errorMessage =
        err instanceof Error ? err.message : "Generation stream failed";
    }
  } finally {
    reader.releaseLock();
  }

  // Let in-flight automatic actions finish and reconcile their durable rows
  // into the message parts so a stop/error never loses a completed result.
  if (opts.toolContext.autoActionPromises.size > 0) {
    await Promise.allSettled([...opts.toolContext.autoActionPromises.values()]);
  }

  let finalStatus =
    acc.sawAbort || opts.controller.signal.aborted
      ? "stopped"
      : acc.errorMessage
        ? "error"
        : "complete";

  // Match pending decisions to emitted tool calls that have no result yet.
  const resultCallIds = new Set<string>();
  for (const part of acc.parts) {
    if (part.type === "tool-result") resultCallIds.add(part.toolCallId);
  }
  const pendingDecisions =
    finalStatus === "complete"
      ? [...opts.toolContext.callDecisions.entries()].filter(
          ([toolCallId, decision]) =>
            decision.kind === "pending" &&
            acc.parts.some(
              (p) =>
                p.type === "tool-call" &&
                p.toolCallId === toolCallId &&
                !resultCallIds.has(toolCallId)
            )
        )
      : [];

  if (opts.toolContext.autoActionPromises.size > 0) {
    try {
      const rows = await prisma.conversationToolApproval.findMany({
        where: {
          messageId: opts.assistantMessageId,
          status: { in: ["done", "failed", "rejected", "unknown"] },
        },
        select: {
          toolCallId: true,
          toolName: true,
          status: true,
          input: true,
          result: true,
          error: true,
        },
      });
      const reconciled = appendMissingApprovalResults(acc.parts, rows);
      if (reconciled.changed) {
        acc.parts = reconciled.parts as StoredMessagePart[];
      }
    } catch (err) {
      console.error("[Chat] Failed to reconcile approval results:", err);
    }
  }

  let finalErrorMessage = acc.errorMessage;
  if (pendingDecisions.length > 0) {
    finalStatus = "awaiting_approval";
    finalErrorMessage = null;
  } else if (finalStatus === "complete") {
    finalErrorMessage = null;
  }

  // Keep reasoning parts that have providerMetadata even when text is empty
  // (e.g. Anthropic `redacted_thinking`), and keep all tool-call/result parts.
  const nonEmptyParts = acc.parts.filter((p) => {
    if (p.type === "text") return p.text.length > 0;
    if (p.type === "reasoning") {
      return p.text.length > 0 || Boolean(p.providerMetadata);
    }
    return true;
  });

  const assistantText = nonEmptyParts
    .filter((p): p is Extract<StoredMessagePart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");

  const toolCallIndex = new Map<string, number>();
  let callOrder = 0;
  for (const part of nonEmptyParts) {
    if (part.type === "tool-call" && !toolCallIndex.has(part.toolCallId)) {
      toolCallIndex.set(part.toolCallId, callOrder++);
    }
  }

  const pendingRows = pendingDecisions.flatMap(([toolCallId, decision]) => {
    if (decision.kind !== "pending") return [];
    const callPart = nonEmptyParts.find(
      (p) => p.type === "tool-call" && p.toolCallId === toolCallId
    );
    const toolName =
      callPart && callPart.type === "tool-call" ? callPart.toolName : "";
    if (!toolName) return [];
    return [
      {
        conversationId: opts.conversationId,
        messageId: opts.assistantMessageId,
        toolCallId,
        toolName,
        input: sanitizeJsonValue(
          decision.input ?? (callPart && callPart.type === "tool-call" ? callPart.input : {})
        ) as object,
        preview: sanitizeJsonValue(decision.preview ?? {}) as object,
        order: toolCallIndex.get(toolCallId) ?? callOrder++,
        status: "pending",
      },
    ];
  });

  try {
    await prisma.$transaction(async (tx) => {
      await tx.conversationMessage.update({
        where: { id: opts.assistantMessageId },
        data: {
          parts: nonEmptyParts as unknown as Prisma.InputJsonValue,
          status: finalStatus,
          error: finalStatus === "error" ? finalErrorMessage : null,
          inputTokens: acc.inputTokens,
          lastStepInputTokens: acc.lastStepInputTokens ?? acc.inputTokens,
          outputTokens: acc.outputTokens,
          reasoningTokens: acc.reasoningTokens,
          toolStepLimitReached: opts.loopState.toolStepLimitReached,
          budgetLimitReached: opts.loopState.budgetLimitReached,
          streamingStartedAt: null,
        },
      });
      if (pendingRows.length > 0) {
        await tx.conversationToolApproval.createMany({
          data: pendingRows,
          skipDuplicates: true,
        });
      }
      await tx.conversation.update({
        where: { id: opts.conversationId },
        data: { lastMessageAt: new Date() },
      });
    });
  } catch (err) {
    console.error("[Chat] Failed to persist assistant message:", err);
  } finally {
    unregisterActiveGeneration(opts.conversationId, opts.controller);
  }

  // Generate a title after the first reply finally finishes; waiting for
  // approval is not "finished".
  if (opts.isFirstTurn && finalStatus !== "awaiting_approval") {
    if (finalStatus === "complete") {
      void generateConversationTitle(
        opts.userId,
        opts.conversationId,
        opts.userText,
        assistantText
      );
    } else {
      void setFallbackConversationTitle(
        opts.userId,
        opts.conversationId,
        opts.userText
      );
    }
  }
}
