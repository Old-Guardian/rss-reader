/**
 * Fail-closed execution gate for tools whose calls can require approval.
 * The stream's toolApproval callback records a decision per toolCallId in the
 * request-scoped ToolContext; execute refuses to run unless that map agrees.
 *
 * Automatically executed action tools (allowed for this conversation) are
 * recorded in ConversationToolApproval with status `executing` before the
 * write and updated to `done`/`failed` after it, so a crash never loses the
 * record of an action that may have changed the library.
 */
import type { Tool } from "ai";
import { prisma } from "@/lib/prisma";
import type { ToolContext, ToolDefinition } from "./types";

function sanitizeJson(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function isErrorOutput(output: unknown): output is { error: string } {
  return Boolean(
    output &&
      typeof output === "object" &&
      !Array.isArray(output) &&
      typeof (output as { error?: unknown }).error === "string"
  );
}

export function wrapToolForGate(
  ctx: ToolContext,
  def: ToolDefinition,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  toolObj: Tool<any, any>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Tool<any, any> {
  const original = toolObj.execute;
  if (!original) return toolObj;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  toolObj.execute = ((input: unknown, options: any) => {
    if (!ctx.allowedToolNames.has(def.name)) {
      return { error: `Tool "${def.name}" is not enabled for this agent.` };
    }
    const toolCallId =
      typeof options?.toolCallId === "string" ? options.toolCallId : "";
    const decision = ctx.callDecisions.get(toolCallId);

    if (decision?.kind === "invalid") {
      return { error: decision.error };
    }

    if (def.kind === "action" || def.name === "fetch_url") {
      if (!toolCallId || decision?.kind !== "auto") {
        return {
          error: "This tool call was not approved for automatic execution.",
        };
      }
    }

    if (def.kind === "action") {
      const preview = decision?.preview ?? {};
      const run = async (): Promise<unknown> => {
        let rowId: string | null = null;
        try {
          const row = await prisma.conversationToolApproval.create({
            data: {
              conversationId: ctx.conversationId,
              messageId: ctx.assistantMessageId,
              toolCallId,
              toolName: def.name,
              input: sanitizeJson(input) as object,
              preview: sanitizeJson(preview) as object,
              order: ctx.nextApprovalOrder++,
              status: "executing",
              answeredAt: null,
            },
            select: { id: true },
          });
          rowId = row.id;
        } catch (err) {
          console.error("[ToolGate] Failed to record automatic action:", err);
          return {
            error:
              "Could not record this action safely, so it was not executed.",
          };
        }

        let output: unknown;
        try {
          output = await Promise.resolve(original(input, options));
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "Action execution failed.";
          await prisma.conversationToolApproval
            .updateMany({
              where: { id: rowId, status: "executing" },
              data: {
                status: "failed",
                error: message,
              },
            })
            .catch(() => {});
          throw err;
        }

        if (isErrorOutput(output)) {
          await prisma.conversationToolApproval
            .updateMany({
              where: { id: rowId, status: "executing" },
              data: {
                status: "failed",
                error: output.error,
                result: sanitizeJson(output) as object,
              },
            })
            .catch((err) => {
              console.error("[ToolGate] Failed to record action result:", err);
            });
        } else {
          await prisma.conversationToolApproval
            .updateMany({
              where: { id: rowId, status: "executing" },
              data: {
                status: "done",
                result: sanitizeJson(output) as object,
              },
            })
            .catch((err) => {
              console.error("[ToolGate] Failed to record action result:", err);
            });
        }
        return output;
      };

      const promise = run();
      ctx.autoActionPromises.set(toolCallId, promise);
      return promise;
    }

    return original(input, options);
  }) as typeof toolObj.execute;
  return toolObj;
}
