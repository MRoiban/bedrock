import { BedrockError } from "bedrock";

/** A BedrockError that knows its HTTP status and may carry extra machine-readable fields. */
export class CommsError extends BedrockError {
  constructor(code: string, message: string, hint: string, readonly status = 400, readonly extra: Record<string, unknown> = {}) {
    super(code, message, hint);
  }
}

const STATUS: Record<string, number> = {
  INVALID_ARGS: 400, INVALID_JSON: 400, NO_ROUTE: 400, UNKNOWN_DESTINATION: 400,
  UNAUTHENTICATED: 401, UNKNOWN_CLIENT: 401, FORBIDDEN: 403, RECIPIENT_NOT_ALLOWED: 403,
  NOT_FOUND: 404, IDEMPOTENCY_CONFLICT: 409, MESSAGE_TOO_LARGE: 413, RATE_LIMITED: 429,
};

export function errorResponse(error: unknown) {
  if (!(error instanceof BedrockError)) console.error("[comms] unexpected error", error);
  const typed = error instanceof BedrockError ? error
    : new BedrockError("INTERNAL_ERROR", "comms hit an unexpected error.", "Retry; if it persists, check `bedrock logs comms`.");
  const status = typed instanceof CommsError ? typed.status : STATUS[typed.code] ?? (typed.code === "INTERNAL_ERROR" ? 500 : 400);
  const extra = typed instanceof CommsError ? typed.extra : {};
  return Response.json({ ok: false, error: { code: typed.code, message: typed.message, hint: typed.hint, ...extra } }, { status });
}

export const ok = (value: unknown, status = 200) => Response.json({ ok: true, value }, { status });

/** Route wrapper: every API response, including failures, uses the Bedrock envelope. */
export function guarded<A extends unknown[]>(handler: (...args: A) => Promise<Response>) {
  return async (...args: A) => { try { return await handler(...args); } catch (error) { return errorResponse(error); } };
}
