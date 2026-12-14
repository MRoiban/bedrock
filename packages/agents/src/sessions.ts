import { and, eq, inArray, isNotNull, isNull, lt, ne, or, sql, type DetachedContext } from "bedrock";
import { resolve } from "node:path";
import { CodexRoutes, WEB_PREFIX } from "./codex";
import { sessions } from "./schema";
import { fail, type Adapter, type Provider, type RunRequest } from "./types";

const HOUR = 60 * 60_000;
// The caller keeps a chat for 24 hours. Leave two hours of margin.
const KEEP = 26 * HOUR;
type Context = Pick<DetachedContext, "read" | "write">;

export async function resume(ctx: Context, id: string, caller: string, provider: Provider, folder: string, model?: string) {
  // A fork and a cleanup must reserve the same row before either calls the vendor.
  return ctx.write(({ db }) => {
    const row = db.select().from(sessions).where(eq(sessions.id, id)).get();
    if (!row || row.caller !== caller || row.provider !== provider || !row.workspace || resolve(row.workspace) !== folder) {
      throw fail("AGENT_SESSION_GONE", "No matching session in this workspace.", "Start a new session without the previous id.");
    }
    if (row.cleanupAt !== null && row.cleanupAt > Date.now() - HOUR / 2) {
      throw fail("AGENT_SESSION_GONE", "This session is expiring.", "Start a new session without the previous id.");
    }
    if (provider === "codex" && row.codexModel !== null && model && model.startsWith(WEB_PREFIX) !== row.codexModel.startsWith(WEB_PREFIX)) {
      throw fail("INVALID_AGENT_RUN", "The model belongs to another Codex home.", "Omit the model to continue in the original home.");
    }
    db.update(sessions).set({ lastUsedAt: Date.now(), cleanupAt: null, retryAt: null }).where(eq(sessions.id, id)).run();
    return model || row.codexModel || null;
  });
}

export async function remember(ctx: Context, id: string, run: RunRequest, caller: string) {
  if (run.profile !== "agent" || !run.workspace || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return;
  const now = Date.now();
  await ctx.write(({ db }) => {
    db.insert(sessions).values({ id, provider: run.provider, caller, workspace: run.workspace!, parent: run.session ?? null,
      codexModel: run.provider === "codex" ? run.model ?? "" : null, lastUsedAt: now })
      .onConflictDoUpdate({ target: sessions.id, set: { lastUsedAt: now, cleanupAt: null, retryAt: null } }).run();
  }).catch(error => console.error("[agents] could not record a session", (error as Error).message));
}

export async function sweepSessions(ctx: Context, adapters: Record<Provider, Adapter>, stopping: () => boolean, now: number) {
  const leaf = sql`NOT EXISTS (SELECT 1 FROM sessions AS child WHERE child.parent = sessions.id)`;
  // A crashed job's claims expire before the next hourly sweep. Failed rows go behind untried ones.
  const supported = Object.entries(adapters).filter(([, adapter]) => adapter.forget).map(([name]) => name);
  if (!supported.length) return 0;
  const routable = adapters.codex instanceof CodexRoutes ? or(ne(sessions.provider, "codex"), isNotNull(sessions.codexModel)) : undefined;
  const idle = and(lt(sessions.lastUsedAt, now - KEEP), leaf, inArray(sessions.provider, supported), routable,
    or(isNull(sessions.cleanupAt), lt(sessions.cleanupAt, now - HOUR / 2)),
    or(isNull(sessions.retryAt), lt(sessions.retryAt, now)));
  const started = Date.now();
  let deleted = 0;
  for (let pass = 0; pass < 20 && !stopping(); pass++) {
    const candidates = await ctx.read(({ db }) => db.select().from(sessions).where(idle)
      .orderBy(sessions.retryAt, sessions.lastUsedAt, sessions.id).limit(100).all());
    if (!candidates.length) break;
    for (const row of candidates) {
      if (stopping()) return deleted;
      const claimed = await ctx.write(({ db }) => db.update(sessions).set({ cleanupAt: now + Math.max(0, Date.now() - started) })
        .where(and(eq(sessions.id, row.id), idle)).returning().get() ?? null);
      if (!claimed) continue;
      const claim = and(eq(sessions.id, claimed.id), eq(sessions.cleanupAt, claimed.cleanupAt!));
      const release = (retryAt: number | null) => ctx.write(({ db }) => {
        db.update(sessions).set({ cleanupAt: null, retryAt }).where(claim).run();
      });
      if (stopping()) { await release(null); return deleted; }
      const adapter = adapters[claimed.provider as Provider];
      try {
        await adapter.forget!(claimed.id, claimed.workspace, claimed.codexModel);
      } catch (error) {
        // Only the sweeper backs off. A transient refusal must not block a new fork.
        await release(now + HOUR / 2);
        console.error("[agents] could not delete session", claimed.id, (error as Error).message);
        continue;
      }
      const removed = await ctx.write(({ db }) => db.delete(sessions).where(and(claim,
        eq(sessions.lastUsedAt, claimed.lastUsedAt), leaf)).returning({ id: sessions.id }).get() ?? null);
      if (removed) deleted++;
    }
  }
  return deleted;
}
