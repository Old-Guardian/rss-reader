import { USAGE_URL } from "./config";
import type { AITask } from "@/lib/ai/registry";

export type PlanStatus =
  | "not_connected"
  | "awaiting_callback"
  | "connected"
  | "needs_reconnect"
  | "paused";

export interface PlanConnectionDTO {
  status: PlanStatus;
  usageUrl: string;
  pendingExpiresAt: string | null;
  issuedClientRegistered: boolean;
  scheduledUseAllowed: boolean;
  affectedTasks?: AITask[];
  affectedAgents?: Array<{ id: string; name: string }>;
}

export interface PlanConnectionState {
  status: string;
  clientId: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  pendingSignIn: string | null;
  pendingExpiresAt: Date | null;
  scheduledUseAllowedAt: Date | null;
}

export function computePlanStatus(
  connection: PlanConnectionState | null | undefined,
  userCount: number,
  now: number = Date.now()
): PlanStatus {
  if (userCount !== 1) return "paused";
  if (
    connection?.status === "connected" &&
    connection.accessToken &&
    connection.refreshToken
  ) {
    return "connected";
  }
  if (connection?.status === "needs_reconnect") return "needs_reconnect";
  if (
    connection?.pendingSignIn &&
    connection.pendingExpiresAt &&
    connection.pendingExpiresAt.getTime() > now
  ) {
    return "awaiting_callback";
  }
  return "not_connected";
}

export function buildPlanConnectionDTO(
  connection: PlanConnectionState | null | undefined,
  userCount: number,
  now: number = Date.now()
): PlanConnectionDTO {
  const status = computePlanStatus(connection, userCount, now);
  return {
    status,
    usageUrl: USAGE_URL,
    pendingExpiresAt:
      connection?.pendingSignIn &&
      connection.pendingExpiresAt &&
      connection.pendingExpiresAt.getTime() > now
        ? connection.pendingExpiresAt.toISOString()
        : null,
    issuedClientRegistered: Boolean(connection?.clientId),
    scheduledUseAllowed: Boolean(connection?.scheduledUseAllowedAt),
  };
}
