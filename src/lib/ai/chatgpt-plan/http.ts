import { NextResponse } from "next/server";
import { LoginError, PlanError, unwrapPlanError, type PlanErrorReason } from "./errors";

export function planErrorStatus(reason: PlanErrorReason): number {
  switch (reason) {
    case "usage_limit":
      return 429;
    case "multiple_users":
    case "not_eligible":
      return 403;
    case "reauthorization_required":
      return 401;
    case "model_unavailable":
      return 409;
    case "unsupported":
      return 400;
    case "temporary":
      return 503;
  }
}

export function planErrorResponse(error: unknown): NextResponse | null {
  const planErr = unwrapPlanError(error);
  if (planErr) {
    return NextResponse.json(
      { error: planErr.userMessage, code: planErr.reason },
      { status: planErrorStatus(planErr.reason) }
    );
  }
  if (error instanceof PlanError) {
    return NextResponse.json(
      { error: error.userMessage, code: error.reason },
      { status: planErrorStatus(error.reason) }
    );
  }
  if (error instanceof LoginError) {
    const status =
      error.reason === "temporary" || error.reason === "token_exchange"
        ? 502
        : 400;
    return NextResponse.json(
      { error: error.message, code: error.reason },
      { status }
    );
  }
  return null;
}

export function genericOrPlanError(
  error: unknown,
  fallbackMessage: string
): NextResponse {
  const planResponse = planErrorResponse(error);
  if (planResponse) return planResponse;
  console.error(`${fallbackMessage}:`, error);
  return NextResponse.json({ error: fallbackMessage }, { status: 500 });
}
