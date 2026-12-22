import type { FunctionContext, User } from "../config";
import type { createExecutor } from "./functions";
import { asBedrockError } from "../error";
import { and, eq, isNull } from "drizzle-orm";
import { CALLER } from "../connect/names";
import { pebbleTokens } from "./token-schema";

// Only the supervising parent can reach this IPC operation; it is not an HTTP route.
export async function handleServiceToken(execute: ReturnType<typeof createExecutor>, message: unknown) {
  const { requestId, user, input, id } = message as { requestId: string; user: User; input?: { name?: string; permissions?: string[]; caller?: string; keep?: string }; id?: string };
  try {
    const result = await execute("mutation", "service-token", null, new Request("http://localhost"), { user }, ctx => {
      if (id !== undefined) { ctx.tokens.revoke(id); return { revoked: true }; }
      if (input?.keep) return { revoked: revokeOlder(ctx, input.caller!, input.keep) };
      const created = ctx.tokens.create({ name: input?.name!, permissions: input?.permissions! });
      if (input?.caller) ctx.db.update(pebbleTokens).set({ metadata: JSON.stringify({ [CALLER]: input.caller }) }).where(eq(pebbleTokens.id, created.id)).run();
      return { id: created.id, token: created.token };
    });
    return { op: "reply", requestId, value: result.value };
  } catch (error) { return { op: "reply", requestId, error: asBedrockError(error).toJSON() }; }
}

// Whoever ran `bedrock connect` before, one pebble keeps one token: any creator may replace it.
function revokeOlder(ctx: FunctionContext, caller: string, keep: string) {
  const live = ctx.db.select({ id: pebbleTokens.id, metadata: pebbleTokens.metadata }).from(pebbleTokens).where(isNull(pebbleTokens.revokedAt)).all();
  const old = live.filter(row => row.id !== keep && row.metadata && JSON.parse(row.metadata)[CALLER] === caller);
  for (const { id } of old) ctx.db.update(pebbleTokens).set({ revokedAt: Date.now() }).where(and(eq(pebbleTokens.id, id), isNull(pebbleTokens.revokedAt))).run();
  return old.length;
}
