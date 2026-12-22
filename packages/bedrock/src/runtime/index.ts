import { databaseReadable } from "../db/readable";
import { isPublicRoute, publicRouteKeys } from "../config/public-route";
import { createServices } from "./services";
import { createApplicationSockets, isApplication, type RuntimeSocketData } from "./sockets";
import { createJobs } from "../jobs";
import { createFileHandler } from "../storage/http";
import { resolve, join } from "node:path";
import type { PebbleConfig } from "../config";
import { definePebble, socketSize, DEFAULT_SOCKET_MESSAGE_SIZE } from "../config";
import { openDatabase, defaultDataDir, applyMigrations } from "../db";
import { BedrockError, asBedrockError } from "../error";
import type { SocketData } from "../sync";
import { requirePermission } from "./tokens";
import { checkAccess } from "./access";
import { createExecutor } from "./functions";
import { slotOptions } from "./slots";
import { loadWeb } from "./web";
import { animaPrefix, createAnimaHandler } from "./anima";
import { errorResponse, functionHandler } from "./http";
import { loadPebble } from "./load";
import { oauthScopes } from "../config/token-permissions";

export type StartPebbleOptions = ({ dir: string; pebble?: never } | { pebble: PebbleConfig; dir?: string }) & {
  dataDir?: string;
  port?: number;
  dev?: boolean;
  /** Disable scheduled dispatch while retaining explicit jobs.run(). */
  cron?: boolean;
  onJob?: (event: import("../daemon/alerts/model").JobEvent) => void;
  /** The daemon starts exclusive services after the previous child exits. */
  deferExclusive?: boolean;
  /** Reject fetch inside queue slots. On unless the caller opts out; production child processes decide from their environment. */
  strictSlots?: boolean;
};

export async function startPebble(options: StartPebbleOptions) {
  const dir = resolve(options.dir ?? process.cwd());
  const pebble = options.pebble ? definePebble(options.pebble) : await loadPebble(dir);
  const database = openDatabase(options.dataDir ?? defaultDataDir(pebble.name), pebble.schema, !!pebble.tokens);
  const services = createServices(pebble.services ?? {});
  let executor: ReturnType<typeof createExecutor> | undefined;
  try {
    const oauth = oauthScopes(pebble) ? await import("./oauth") : null;
    if (oauth) database.sqlite.exec(oauth.oauthMigration);
    await applyMigrations(database.sqlite, join(dir, "migrations"), process.env.BEDROCK_LIVE_MIGRATION === "1");
    database.refreshTracking();
    const execute = executor = createExecutor(pebble, database, services.values, slotOptions(pebble.name, options.strictSlots ?? true));
    const serviceContext = await execute.detached(new Request("http://localhost"), ctx => ctx, { user: null }, undefined, "services");
    const ctx = { metrics: serviceContext.metrics, pebble, dataDir: database.dataDir, read: serviceContext.read, write: serviceContext.write, log: (...values: unknown[]) => console.log(`[${pebble.name}]`, ...values) };
    await services.start(ctx);
    // Retiring a scheduler prevents overlap, but a replacement can still tick in the same minute.
    async function claimMinute(name: string, scheduled: number) {
      const result = await execute.job(() => {
        database.sqlite.exec("CREATE TABLE IF NOT EXISTS _bedrock_job_minutes (name TEXT PRIMARY KEY, minute INTEGER NOT NULL)");
        return database.sqlite.query("INSERT INTO _bedrock_job_minutes VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET minute=excluded.minute WHERE minute != excluded.minute").run(name, scheduled).changes;
      }, name);
      return result.value === 1;
    }
    const jobs = createJobs(pebble.jobs ?? {}, (name, _handler, definition) => definition.transaction === false
      ? execute.detached(new Request("http://localhost/_bedrock/jobs"), definition.run, { user: null }, undefined, `job ${name}`)
      : execute.job(definition.run, name), undefined, undefined, options.onJob, options.deferExclusive && !options.dev ? claimMinute : undefined);
    let stopping: Promise<void> | undefined;
    const startExclusive = async () => {
      const result = await services.startExclusive(ctx);
      if (!stopping && options.cron !== false) jobs.start();
      return result;
    };
    if (!options.deferExclusive) await services.startExclusive(ctx);
    const files = createFileHandler(pebble, execute, join(database.dataDir, "uploads"));
    await files.cleanup();
    const release = process.env.BEDROCK_RELEASE_ID || `local-${crypto.randomUUID().slice(0, 8)}`;
    const sync = pebble.sync === true ? (await import("../sync")).createSync(execute, release) : undefined;
    const appSockets = createApplicationSockets(pebble, execute);
    const web = await loadWeb(dir, pebble.web, options.dev === true);
    // Bun's generated bundle assets outrank root params and bypass our handler wrappers.
    if ((web.html || web.bundled) && pebble.access && pebble.access !== "public" && publicRouteKeys(pebble.routes).some(key => /^(GET|HEAD) \/:[^/]+$/.test(key)))
      throw new BedrockError("INVALID_PUBLIC_ROUTE", "Root public parameter routes conflict with bundled web assets.", "Use a namespaced public parameter route (such as /files/:id), a static public route, or a static web directory.");
    const routes: Record<string, any> = {};
    for (const [key, handler] of Object.entries(pebble.routes ?? {})) {
      const match = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/.*)$/.exec(key);
      if (!match || match[2] === "/_bedrock" || match[2]!.startsWith("/_bedrock/")) throw new BedrockError("INVALID_ROUTE", `Invalid or reserved route: ${key}`, "Use METHOD /path outside /_bedrock/.");
      const path = match[2]!;
      routes[path] ??= {};
      routes[path][match[1]!] = async (request: Request, server: Bun.Server<undefined>) => {
        try {
          const identity = isPublicRoute(handler) ? { user: null, token: null } : undefined;
          if (identity) {
            for (const name of [...request.headers.keys()]) if (name === "cookie" || name === "authorization" || name.startsWith("x-bedrock-")) request.headers.delete(name);
          }
          return typeof handler === "function"
            ? (await execute.route(request, ctx => handler(request, server, ctx), identity ? undefined : `route:${key}`, identity, key)).value as Response
            : await execute.detached(request, ctx => handler.run(request, server, ctx), identity, identity ? undefined : `route:${key}`, key);
        } catch (error) { return errorResponse(error); }
      };
    }
    if (web.html && !Object.hasOwn(routes, "/*")) routes["/*"] = web.html;
    if (web.bundled) {
      if (!Object.hasOwn(routes, "/*")) routes["/*"] = web.staticResponse;
      for (const path of web.assets ?? []) {
        routes[path] ??= {};
        routes[path].GET ??= web.staticResponse;
        routes[path].HEAD ??= web.staticResponse;
      }
    }
    if (oauth) Object.assign(routes, oauth.oauthRoutes(pebble, execute));
    routes["/_bedrock/files/*"] = files.handle;
    routes[`${animaPrefix}*`] = createAnimaHandler(dir);
    routes["/_bedrock/health"] = { GET: () => Response.json({ ok: true, metrics: pebble.metrics ?? {}, exclusive_services: services.exclusiveNames, name: pebble.name, access: pebble.access ?? "public", stopTimeout: services.stopTimeout, public_routes: publicRouteKeys(pebble.routes), oauth: oauthScopes(pebble) !== null, backup: pebble.backup ?? null, sleep: pebble.sleep ?? null, jobs: Object.keys(pebble.jobs ?? {}), job_schedules: Object.entries(pebble.jobs ?? {}).map(([name, job]) => ({ name, cron: job.cron })), services: Object.keys(pebble.services ?? {}) }) };
    routes["/_bedrock/q/:name"] = { POST: functionHandler(execute, "query") };
    routes["/_bedrock/m/:name"] = { POST: functionHandler(execute, "mutation") };
    routes["/_bedrock/*"] = () => Response.json({ ok: false, error: new BedrockError("NOT_FOUND", "Unknown Bedrock endpoint.", "Use POST /_bedrock/q/<name> or /_bedrock/m/<name>.").toJSON() }, { status: 404 });
    if (sync) routes["/_bedrock/ws"] = async (request: Request, server: Bun.Server<SocketData>) => {
      try {
        const { user, token } = await execute.identify(request);
        requirePermission(token, "*");
        checkAccess(pebble, user);
        if (server.upgrade(request, { data: { user, token, request } })) return;
        return Response.json({ ok: false, error: new BedrockError("WEBSOCKET_REQUIRED", "WebSocket upgrade required.", "Open this endpoint with a WebSocket client.").toJSON() }, { status: 426 });
      } catch (error) { return errorResponse(error); }
    };
    for (const path of Object.keys(pebble.sockets ?? {})) {
      routes[path] ??= {};
      if (routes[path].GET) throw new BedrockError("INVALID_SOCKET", `Socket conflicts with GET route: ${path}`, "Choose a separate socket path.");
      routes[path].GET = (request: Request, server: Bun.Server<RuntimeSocketData>) => appSockets.upgrade(path, request, server);
    }
    const server = Bun.serve<RuntimeSocketData>({
      // Public HTML must not inherit Bun's development Host restrictions from the environment.
      development: options.dev === true ? { hmr: true } : false,
      websocket: {
        maxPayloadLength: Math.max(64 * 1024, ...Object.values(pebble.sockets ?? {}).map(socket => socketSize(socket.maxMessageSize ?? DEFAULT_SOCKET_MESSAGE_SIZE))),
        idleTimeout: 60, sendPings: true,
        // Application handlers own throttling; sync still closes slow consumers in its send helper.
        backpressureLimit: Math.max(1024 * 1024, ...Object.values(pebble.sockets ?? {}).map(socket => socket.backpressureLimit === undefined ? 2 ** 31 - 1 : socketSize(socket.backpressureLimit))),
        closeOnBackpressureLimit: Object.keys(pebble.sockets ?? {}).length === 0,
        open(ws) { if (isApplication(ws.data)) appSockets.websocket.open!(ws as any); else sync?.websocket.open!(ws as any); },
        message(ws, message) {
          const limit = isApplication(ws.data) ? socketSize(ws.data.definition.maxMessageSize ?? DEFAULT_SOCKET_MESSAGE_SIZE) : 64 * 1024;
          if ((typeof message === "string" ? Buffer.byteLength(message) : message.byteLength) > limit) { ws.close(1009, "Message too big"); return; }
          if (isApplication(ws.data)) appSockets.websocket.message(ws as any, message); else sync?.websocket.message(ws as any, message); },
        close(ws, code, reason) { if (isApplication(ws.data)) appSockets.websocket.close!(ws as any, code, reason); else sync?.websocket.close!(ws as any); },
        drain(ws) { if (isApplication(ws.data)) appSockets.websocket.drain!(ws as any); },
      },
      // Slow handlers and quiet streams must stay alive behind the daemon.
      idleTimeout: 0,
      maxRequestBodySize: pebble.maxRequestBodySize ?? 90 * 1024 ** 2,
      hostname: "127.0.0.1", port: options.port ?? 3000, routes,
      async fetch(request) {
        if (web.staticResponse && ["GET", "HEAD"].includes(request.method)) return web.staticResponse(request);
        return new Response("Not found", { status: 404 });
      },
      error: errorResponse,
    });
    const storageCleanup = setInterval(() => { void files.cleanup().catch(error => console.error("Upload cleanup failed", error)); }, 60 * 60 * 1000);
    storageCleanup.unref();
    const tokenCleanup = pebble.tokens ? setInterval(() => { void execute.flushTokens().catch(error => console.error("Token usage flush failed", error)); }, 60_000) : undefined;
    tokenCleanup?.unref();
    if (!options.deferExclusive && options.cron !== false) jobs.start();
    return {
      server, pebble, startExclusive,
      readiness() {
        if (stopping) return { state: "stopped" as const };
        if (!databaseReadable(database.sqlite, "sqlite_schema")) return { state: "failed" as const };
        return { state: services.ready() ? "ready" as const : "degraded" as const };
      }, stopTimeout: services.stopTimeout, db: database.db, execute, jobs,
      async canIdle() {
        return !jobs.busy() && !Object.keys(pebble.services ?? {}).length
          && !server.pendingRequests && !server.pendingWebSockets && !execute.pending() && !await files.active();
      },
      stop() {
        return stopping ??= (async () => {
          const checkpointDeadline = Date.now() + services.stopTimeout + 500;
          clearInterval(storageCleanup);
          clearInterval(tokenCleanup);
          const draining = server.stop(false);
          sync?.close();
          appSockets.close();
          const jobsDone = jobs.stop();
          await Promise.race([jobsDone, Bun.sleep(500)]);
          await services.stop();
          await server.stop(true);
          await draining;
          await jobsDone;
          await execute.close();
          await database.closeAsync(checkpointDeadline);
        })();
      },
    };
  } catch (error) {
    await services.stop();
    await executor?.close();
    await database.closeAsync();
    throw asBedrockError(error, "START_FAILED", "Check the pebble configuration, web entry, migrations, and port.");
  }
}

export { fileResponse } from '../storage/http';
