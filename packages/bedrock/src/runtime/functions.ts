import { serverMetrics } from "./metrics";
import { reportedServerErrors, reportServerError } from "./errors";
import { getTableName } from "drizzle-orm";
import { join } from "node:path";
import { createStorage, type StorageEffects } from "../storage";
import type { DetachedContext, FunctionContext, PebbleConfig, User } from "../config";
import type { openDatabase } from "../db";
import { BedrockError, asBedrockError } from "../error";
import { checkAccess } from "./access";
import { nestedSlot, recordCommit, runSlot, slotInfo, slotOptions, type SlotOptions } from "./slots";
import { createTokens, requirePermission, storagePermission, type RequestIdentity } from "./tokens";
import { chooseIdempotencyKey, createIdempotency, idempotencyScope } from "./idempotency";

export interface ExecuteOptions {
  idempotencyKey?: string;
  http?: boolean;
  /** Names internal slots (route key, job name) in slow-slot warnings. */
  label?: string;
}

export function createExecutor(pebble: PebbleConfig, database: ReturnType<typeof openDatabase>, services: Record<string, any> = {}, slots: SlotOptions = slotOptions(pebble.name, true)) {
  const filesRoot = join(database.dataDir, "files");
  const metrics = serverMetrics(pebble.metrics);
  const tokens = createTokens(pebble, database.sqlite, database.db);
  const idempotency = createIdempotency(database.sqlite);
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  let pending = 0;
  const nested = () => new BedrockError("NESTED_SLOT", "A database operation would wait on its own queue.", "Use the current context or call the service outside the transaction.");
  const detachedRuns = new Set<Promise<unknown>>();
  const listeners = new Set<(writes: Set<string>) => void>();
  function execute(kind: "query" | "mutation", name: string, args: unknown, request: Request, identity?: { user: User | null; token?: RequestIdentity["token"]; validated?: boolean }, handler?: (ctx: FunctionContext) => unknown, permission?: string, options?: ExecuteOptions) {
    if (closed) return Promise.reject(new BedrockError("PEBBLE_STOPPED", "The pebble has stopped.", "Start a new pebble runtime before executing functions."));
    if (nestedSlot(database)) return Promise.reject(nested());
    pending++;
    const run = tail.then(() => runSlot(slots, slotInfo(kind, name, !!handler, options?.label), async () => {
      if (kind === "mutation") await database.checkpoints.beforeWrite();
      const definitions = kind === "query" ? pebble.queries : pebble.mutations;
      if (!handler && (!definitions || !Object.hasOwn(definitions, name))) {
        throw new BedrockError("FUNCTION_NOT_FOUND", `Unknown ${kind}: ${name}`, "Check the function name in pebble.ts.");
      }
      const definition = handler ? { run: handler, schema: undefined } : definitions![name]!;
      // Resolution is read-only and runs after the preceding slot finishes,
      // before BEGIN, so it cannot join or observe another slot's transaction.
      const resolved = identity ? { ...identity, token: identity.token ?? null } : tokens.identify(request);
      const { user, token } = resolved;
      if (token) checkAccess(pebble, user);
      if (!handler || name === "storage" || permission) requirePermission(token, permission ?? (name === "storage" ? storagePermission(request) : `${kind}:${name}`));
      if (!handler || name === "storage" || (name === "route" && !identity)) checkAccess(pebble, user);
      if (definition.schema && !identity?.validated) {
        const result = await definition.schema["~standard"].validate(args);
        if (result.issues) throw new BedrockError("INVALID_ARGS", result.issues.map(issue => issue.message).join("; "), "Send JSON matching the function's Standard Schema.");
        args = result.value;
      }
      const invalidated = new Set<string>();
      const effects: StorageEffects = { rollback: [], commit: [] };
      let storage: FunctionContext["storage"] | undefined, tokenApi: FunctionContext["tokens"] | undefined;
      const ctx: FunctionContext = {
        metrics: metrics.handle, services, db: database.db, user, token, pebble, request,
        get tokens() { return tokenApi ??= tokens.api(resolved, kind === "mutation"); },
        set tokens(value) { tokenApi = value; },
        get storage() { return storage ??= createStorage(filesRoot, pebble.storage ?? [], ctx, kind === "mutation", effects); },
        set storage(value) { storage = value; },
        invalidate(tables) {
          if (kind === "query") throw new BedrockError("READ_ONLY", "Queries cannot invalidate tables.", "Call invalidate inside a mutation, route, or job.");
          for (const table of tables) {
            const name = typeof table === "string" ? table : getTableName(table);
            if (!database.tableNames.has(name)) throw new BedrockError("UNKNOWN_TABLE", `Unknown table: ${name}`, "Pass a registered Drizzle table object or its SQL table name; register tables in the pebble schema.");
            invalidated.add(name);
          }
        },
      };
      const { sqlite, tracker } = database;
      let committed = false;
      try {
        if (kind === "query") sqlite.exec("PRAGMA query_only=ON");
        sqlite.exec(kind === "query" ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
        if (kind === "mutation" && name === "storage" && token) {
          // Keep the request's identity stable, but verify the grant inside the commit transaction.
          const fresh = tokens.identify(request);
          if (fresh.token?.id !== token.id || fresh.user?.id !== user?.id) {
            throw new BedrockError("UNAUTHENTICATED", "The upload identity changed.", "Authenticate again and retry the upload.");
          }
          requirePermission(fresh.token, storagePermission(request));
        }
        const opened = kind === "mutation" && !handler
          ? idempotency.open(idempotencyScope(resolved), name, chooseIdempotencyKey(options?.idempotencyKey, definition, args), args)
          : null;
        if (opened && "replay" in opened) {
          sqlite.exec("COMMIT");
          committed = true;
          return { value: opened.replay.value, reads: new Set<string>(), writes: new Set<string>(), args };
        }
        let flushed = () => {};
        const result = await tracker.capture(() => {
          if (kind === "mutation" && tokens.hasPending()) flushed = tokens.flush();
          return definition.run(ctx, args);
        });
        if (effects.failure) throw effects.failure.error;
        for (const table of invalidated) result.writes.add(table);
        // Serialize before COMMIT so a bad result still rolls back. HTTP can send that exact response.
        const envelope = { ok: true, value: result.value ?? null };
        const response = options?.http ? Response.json(envelope) : undefined;
        if (!response) JSON.stringify(envelope);
        opened?.record(result.value);
        const commitStarted = performance.now();
        sqlite.exec("COMMIT");
        recordCommit(performance.now() - commitStarted);
        committed = true;
        flushed();
        for (const cleanup of effects.commit) await cleanup().catch(error => console.error("Storage cleanup failed", error));
        return response ? { ...result, args, response } : { ...result, args };
      } catch (error) {
        reportServerError(error, handler ? name : kind);
        if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
        if (!committed) for (const cleanup of effects.rollback) await cleanup().catch(error => console.error("Storage rollback cleanup failed", error));
        const typed = asBedrockError(error, "FUNCTION_FAILED", kind === "query"
          ? "Queries must only read data. Check the query handler and database schema."
          : "Check the mutation handler, arguments, and database schema.", database.dataDir);
        reportedServerErrors.add(typed); throw typed;
      } finally {
        if (kind === "query") sqlite.exec("PRAGMA query_only=OFF");
      }
    }, database)).catch(error => { reportServerError(error, handler ? name : kind); throw error; });
    // Rejections must not poison the queue for later requests.
    tail = run.then(() => { pending--; }, () => { pending--; });
    // Observers run outside the queue slot, so they can safely enqueue queries.
    if (kind === "mutation") void run.then(result => {
      for (const listener of listeners) listener(new Set(result.writes));
    }, () => {});
    return run;
  }
  async function detached<R>(request: Request, handler: (ctx: DetachedContext) => R, identity?: { user: User | null; token?: RequestIdentity["token"] }, permission?: string, label?: string): Promise<Awaited<R>> {
    const run = Promise.resolve().then(async () => {
      if (closed) throw new BedrockError("PEBBLE_STOPPED", "The pebble has stopped.", "Start a new pebble runtime before executing functions.");
      const resolved = identity ? { ...identity, token: identity.token ?? null } : await identify(request);
      const { user, token } = resolved;
      if (token) checkAccess(pebble, user);
      if (permission) {
        requirePermission(token, permission);
        if (!identity) checkAccess(pebble, user);
      }
      const slot = async <T>(kind: "query" | "mutation", fn: (ctx: FunctionContext) => T): Promise<Awaited<T>> => {
        const result = await execute(kind, "detached", null, request, token ? undefined : { user, token }, fn, undefined, { label: label ?? new URL(request.url).pathname });
        return result.value;
      };
      const unavailable = () => { throw new BedrockError("DETACHED_CONTEXT", "Detached handlers cannot access db, storage, or invalidate directly.", "Use ctx.read(ctx => ...) or ctx.write(ctx => ...) for database and storage work."); };
      const ctx: DetachedContext = {
        metrics: metrics.handle, services, user, token, pebble, request,
        read: fn => slot("query", fn),
        write: fn => slot("mutation", fn),
      };
      for (const key of ["db", "storage", "invalidate"]) Object.defineProperty(ctx, key, { get: unavailable });
      try { return await handler(ctx); }
      catch (error) {
        reportServerError(error, label?.startsWith("job ") ? "job" : "route");
        const typed = asBedrockError(error, "FUNCTION_FAILED", "Check the detached handler and its read/write callbacks.");
        reportedServerErrors.add(typed); throw typed;
      }
    });
    detachedRuns.add(run);
    void run.then(() => detachedRuns.delete(run), () => detachedRuns.delete(run));
    return await run;
  }
  // Authentication reads are safe here because the queue has no open slot or
  // transaction; detached handlers and WS upgrades must use this path too.
  function identify(request: Request) {
    if (nestedSlot(database)) return Promise.reject(nested());
    const run = tail.then(() => tokens.identify(request));
    tail = run.catch(() => {});
    return run;
  }
  return Object.assign(execute, {
    identify,
    pending: () => pending + detachedRuns.size,
    async flushTokens() {
      if (nestedSlot(database)) throw nested();
      await tail;
      if (tokens.hasPending()) await execute("mutation", "tokens", null, new Request("http://localhost"), { user: null }, () => {});
    },
    detached,
    storage(kind: "query" | "mutation", request: Request, handler: (ctx: FunctionContext) => unknown, identity?: RequestIdentity) {
      return execute(kind, "storage", null, request, identity, handler, undefined, { label: new URL(request.url).pathname });
    },
    job(handler: (ctx: FunctionContext) => unknown, name = "job") {
      return execute("mutation", "job", null, new Request("http://localhost/_bedrock/jobs"), { user: null }, handler, undefined, { label: name });
    },
    route(request: Request, handler: (ctx: FunctionContext) => unknown, permission?: string, identity?: RequestIdentity, key = new URL(request.url).pathname) {
      return execute("mutation", "route", null, request, identity, handler, permission, { label: key });
    },
    onCommit(listener: (writes: Set<string>) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async close() { closed = true; await Promise.allSettled(detachedRuns); await tail; metrics.close(); },
  });
}
