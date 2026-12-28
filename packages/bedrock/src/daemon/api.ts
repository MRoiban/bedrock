import { backupState as readBackupState } from "../backup/state";
import { suggestDaemonError } from "./suggestions";
import { readConfig } from "./config";
import { alertsApi } from "./alerts/api";
import { issuesApi } from "./issues/api";
import { errorApi } from "./errors/api";
import { collectStatus, telemetryQuery } from "./telemetry/api";
import { tokenCreator } from "./creator";
import type { SessionLinks } from "../auth/session-links";
import { join } from "node:path";
import { authorizeScope, matchesPebble, type TokenScope } from "./token-scope";
import { createConnections } from "./connections";
import { createSecrets } from "./secrets";
import type { BuildInfo } from "../version";
import { daemonFeatures } from "../features";
import { isPreview, previewName } from "../preview";
import { tokenHash } from "./db";
import { validateName } from "../config";
import { BedrockError, asBedrockError } from "../error";
import { escapeHtml, noticePage, wantsPage } from "../auth/http";
import type { DaemonDatabase } from "./db";
import type { Releases } from "./releases";
import type { Supervisor } from "./supervisor";

export function daemonError(error: unknown, request?: Request) {
  const typed = asBedrockError(error, "DAEMON_FAILED", "Check the daemon and pebble logs, then retry.");
  const status = ["UNAUTHORIZED", "UNAUTHENTICATED"].includes(typed.code) ? 401
    : ["FORBIDDEN", "INVALID_IDENTITY", "TOKEN_OWNER_REQUIRED", "CREATOR_NOT_FOUND"].includes(typed.code) ? 403
    : ["PEBBLE_NOT_FOUND", "NOT_FOUND"].includes(typed.code) ? 404
    : ["PEBBLE_BUSY", "PEBBLE_STOPPED", "TOKENS_DISABLED"].includes(typed.code) ? 409
    : ["INVALID_ARGS", "INVALID_TOKEN_PERMISSION", "INVALID_RETURN_URL", "INVALID_OAUTH_STATE", "OAUTH_FAILED", "INVALID_PEBBLE_NAME", "CONFIRM_REQUIRED", "INVALID_ARCHIVE", "UNSAFE_ARCHIVE"].includes(typed.code) ? 400
    : typed.code === "DISK_FULL" ? 507 : typed.code === "UPSTREAM_UNAVAILABLE" ? 502 : 500;
  if (request && wantsPage(request)) return noticePage(status, typed.message, escapeHtml(typed.hint), typed.code);
  return Response.json({ ok: false, error: typed.toJSON() }, { status });
}
export function createApi(db: DaemonDatabase, releases: Releases, supervisor: Supervisor, tunnelStatus = () => ({ running: false, pid: null as number | null }), backups?: ReturnType<typeof import("../backup").createBackups>, config?: import("./config").DaemonConfig, maintenance?: { info: BuildInfo; update: () => Promise<unknown> }, identity?: { adminToken: string; links: SessionLinks; port: () => number }) {
  const secrets = createSecrets(db.home);
  const connections = createConnections(releases, supervisor, secrets);
  const pebbleOrigin = (name: string) => config!.domain === "localhost" ? `http://${name}.localhost:${identity!.port()}` : `https://${name}.${config!.domain}`;
  const instanceId = crypto.randomUUID();
  return async (request: Request) => {
    const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token || !db.accepts(token)) throw new BedrockError("UNAUTHORIZED", "A valid deploy token is required.", "Run bedrock login for the remote server, pass a valid --token, or restart the local daemon to restore its admin token.");
    const scope = db.tokenScope(token);
    authorizeScope(scope, request);
    try { return await route(request, token, scope); }
    catch (error) { throw await suggestDaemonError(error, request, scope, db, supervisor, backups); }
  };
  async function route(request: Request, token: string, scope: TokenScope | null) {
    const alertResponse = await alertsApi(request, supervisor.alerts, scope);
    if (alertResponse) return alertResponse;
    const issueResponse = await issuesApi(request, supervisor.alerts, scope, name => { if (!supervisor.child(name)?.devSource) releases.record(name); });
    if (issueResponse) return issueResponse;
    const records = () => db.list().filter(record => !scope || matchesPebble(scope, record.name));
    const url = new URL(request.url);
    const secretMatch = /^\/api\/pebbles\/([^/]+)\/secrets$/.exec(url.pathname);
    const serviceMatch = /^\/api\/pebbles\/([^/]+)\/service-tokens(?:\/([^/]+))?$/.exec(url.pathname);
    if (secretMatch && ["GET", "PUT"].includes(request.method)) {
      const name = secretMatch[1]!; validateName(name);
      const value = request.method === "GET" ? await secrets.list(name) : await releases.exclusive(name, async () => {
        const body = await request.json().catch(() => { throw new BedrockError("INVALID_ARGS", "Invalid JSON body.", "Send a JSON secrets update."); });
        if (body?.restart === true) releases.record(name);
        const result = await secrets.update(name, body);
        supervisor.logs(name).protect(Object.values(await secrets.env(name)));
        if (body.restart) return { ...result, exclusive_services: (await releases.restart(name)).exclusive_services };
        return result;
      });
      return Response.json({ ok: true, value }, { headers: { "cache-control": "no-store" } });
    }
    const sessionMatch = /^\/api\/pebbles\/([^/]+)\/sessions$/.exec(url.pathname);
    if (sessionMatch && request.method === "POST" && identity && config) {
      const name = sessionMatch[1]!; validateName(name); releases.record(name);
      const user = tokenCreator(db, token, identity.adminToken, config.creators, url.searchParams.get("as"));
      const body = await request.json().catch(() => { throw new BedrockError("INVALID_ARGS", "Invalid JSON body.", "Send { ttl?: \"15m\" }."); });
      const value = identity.links.create(user, name, body?.ttl, pebbleOrigin(name));
      return Response.json({ ok: true, value }, { headers: { "cache-control": "no-store" } });
    }
    if (serviceMatch && (request.method === "POST" && !serviceMatch[2] || request.method === "DELETE" && serviceMatch[2])) {
      const name = serviceMatch[1]!; validateName(name); releases.record(name);
      const user = tokenCreator(db, token, identity?.adminToken ?? "", config?.creators ?? [], url.searchParams.get("as"));
      const body = request.method === "POST" ? await request.json().catch(() => { throw new BedrockError("INVALID_ARGS", "Invalid JSON body.", "Send { name, permissions: string[] }."); }) : undefined;
      const value = await releases.exclusive(name, () => supervisor.serviceTokens(name, user, body, serviceMatch[2]));
      return Response.json({ ok: true, value }, { headers: { "cache-control": "no-store" } });
    }
    const connectMatch = /^\/api\/pebbles\/([^/]+)\/connections$/.exec(url.pathname);
    if (connectMatch && request.method === "POST" && identity && config) {
      const user = tokenCreator(db, token, identity.adminToken, config.creators, url.searchParams.get("as"));
      const body = await request.json().catch(() => { throw new BedrockError("INVALID_ARGS", "Invalid JSON body.", "Send { from, permissions?: string[] }."); });
      const value = await connections.connect(connectMatch[1]!, user, pebbleOrigin(connectMatch[1]!), body);
      return Response.json({ ok: true, value }, { headers: { "cache-control": "no-store" } });
    }
    const errorMatch = /^\/api\/pebbles\/([^/]+)\/errors(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(url.pathname);
    if (errorMatch) {
      const name = errorMatch[1]!; validateName(name); if (!supervisor.child(name)?.devSource) releases.record(name);
      if (!supervisor.telemetry) throw new BedrockError("ERRORS_UNAVAILABLE", "Error tracking is unavailable.", "Restart an updated daemon.");
      return errorApi(request, supervisor.telemetry.errors, name, errorMatch[2], errorMatch[3]);
    }
    const telemetryMatch = /^\/api\/pebbles\/([^/]+)\/(custom-metrics|metrics|events|lifecycle|resources)$/.exec(url.pathname);
    if (telemetryMatch && request.method === "GET") {
      const name = telemetryMatch[1]!; validateName(name); if (!supervisor.child(name)?.devSource) releases.record(name);
      if (!supervisor.telemetry) throw new BedrockError("TELEMETRY_UNAVAILABLE", "Telemetry is not enabled.", "Restart an updated daemon.");
      const query = telemetryQuery(url, telemetryMatch[2] === "custom-metrics" ? "custom" : telemetryMatch[2] as "metrics" | "events" | "lifecycle" | "resources", name);
      if (query.kind === "custom") {
        query.definitions = supervisor.child(name)?.metrics ?? (await Bun.file(join(releases.record(name).release, ".bedrock-idle.json")).json().catch(() => null))?.metrics ?? {};
        const metric = url.searchParams.get("metric"); if (metric) query.metric = metric;
      }
      return Response.json({ ok: true, value: await supervisor.telemetry.query(query) }, { headers: { "cache-control": "no-store" } });
    }
    let value: unknown;
    const backup = /^\/api\/backup\/(run|ls|restore)$/.exec(url.pathname);
    const jobs = /^\/api\/jobs\/([^/]+)$/.exec(url.pathname);
    if (backup && backups) {
      const name = url.searchParams.get("name") ?? undefined;
      if (name) validateName(name);
      if (backup[1] === "run" && request.method === "POST") value = await backups.run(name);
      else if (backup[1] === "ls" && request.method === "GET" && name) value = await backups.list(name);
      else if (backup[1] === "restore" && request.method === "POST" && name) {
        if (url.searchParams.get("confirm") !== "true") throw new BedrockError("CONFIRM_REQUIRED", "Restore replaces the pebble data directory.", "Pass --yes to backup restore.");
        value = await backups.restore(name, url.searchParams.get("at") ?? undefined);
      } else throw new BedrockError("INVALID_ARGS", "Invalid backup operation.", "Use backup run [pebble], ls <pebble>, or restore <pebble> --yes.");
    } else if (jobs && ["GET", "POST"].includes(request.method)) {
      const name = jobs[1]!; validateName(name); releases.record(name);
      const job = url.searchParams.get("job") ?? undefined;
      if (request.method === "POST" && !job) throw new BedrockError("INVALID_ARGS", "A job name is required.", "Use jobs run <pebble> <job>.");
      value = await supervisor.jobs(name, request.method === "POST" ? job : undefined);
    } else if (request.method === "GET" && url.pathname === "/api/pebbles") {
      value = await Promise.all(records().map(async record => ({ ...record, memory: await supervisor.memory(record.name), next_retry_at: supervisor.nextRetryAt(record.name), public_routes: supervisor.child(record.name)?.publicRoutes ?? await Bun.file(join(record.release, ".bedrock-public-routes.json")).json().catch(() => []), port: supervisor.child(record.name)?.port ?? null, pid: supervisor.child(record.name)?.process.pid ?? null })));
    } else if (request.method === "GET" && url.pathname === "/api/status") {
      const backupConfig = (await readConfig(db.home).catch(() => config))?.backup;
      const backupState = await readBackupState(db.home, backupConfig);
      const visible = records();
      const measurable = new Set(supervisor.resourceGroups().map(group => group.pebble));
      const observations = await collectStatus(supervisor.telemetry, visible, measurable);
      value = { ...maintenance?.info, instanceId, features: daemonFeatures, domain: config?.domain, user: db.tokenEmail(token) ?? "server creator token", creatorSignedIn: !scope && !!config?.creators.some(email => db.db.query("SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.email=? AND s.expires_at>? LIMIT 1").get(email, Date.now())), ...(!scope ? { tunnel: tunnelStatus() } : {}), pebbles: await Promise.all(visible.map(async record => {
        const child = supervisor.child(record.name);
        let healthy = false;
        if (child) try {
          const response = await fetch(`http://127.0.0.1:${child.port}/_bedrock/health`, { signal: AbortSignal.timeout(2000) });
          healthy = response.ok;
          await response.body?.cancel();
        } catch {}
        return { name: record.name, ...observations.get(record.name), backup: { last_success_at: backupState?.pebbles?.[record.name] ?? null, interval_ms: backupConfig ? (backupConfig.intervalMinutes ?? 60) * 60000 : null }, readiness: supervisor.alerts?.status(record.name, record.status) ?? { state: "starting", observed_at: null }, memory: await supervisor.memory(record.name), status: record.status, next_retry_at: supervisor.nextRetryAt(record.name), healthy, provenance: record.provenance };
      })) };
    } else if (request.method === "POST" && url.pathname === "/api/self-update" && maintenance) {
      value = await maintenance.update();
    } else if (request.method === "GET" && url.pathname === "/api/tokens") value = db.tokens();
    else if (request.method === "DELETE" && /^\/api\/tokens\/(current|[a-f0-9]{64})$/.test(url.pathname)) {
      const id = url.pathname.split("/").at(-1)!;
      value = { revoked: db.revokeToken(id === "current" ? tokenHash(token) : id) };
    } else if (request.method === "POST" && url.pathname === "/api/tokens") {
      const body = await request.text();
      let input: { name?: string; scope?: unknown } = {};
      try { input = body ? JSON.parse(body) : {}; } catch { throw new BedrockError("INVALID_ARGS", "Invalid JSON body.", "Send { name?, scope?: { pebbles, actions } }."); }
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new BedrockError("INVALID_ARGS", "Invalid token options.", "Send { name?, scope?: { pebbles, actions } }.");
      value = { token: db.createToken(db.tokenEmail(token) ?? undefined, { ...(input.name !== undefined ? { name: input.name } : {}), scope: input.scope, ...(db.tokenOwner(token) ? { userId: db.tokenOwner(token)!.id } : {}) }) };
    }
    else if (request.method === "POST" && url.pathname === "/api/deploy") {
      const name = url.searchParams.get("name") ?? "";
      validateName(name);
      if (isPreview(name)) throw new BedrockError("INVALID_PEBBLE_NAME", `${name} is reserved for a preview.`, "Run bedrock deploy --preview from the original project.");
      value = await releases.deploy(name, request);
    }
    // Its own path: an older daemon answers 404 instead of deploying a preview to production.
    else if (request.method === "POST" && url.pathname === "/api/preview") {
      const base = url.searchParams.get("name") ?? "";
      validateName(base);
      const name = previewName(base);
      releases.record(base);
      const deployed = await releases.deploy(name, request, base);
      value = { ...deployed, base, url: pebbleOrigin(name), services: Object.values((await Bun.file(join(deployed.release, ".bedrock-idle.json")).json()).services ?? []) };
    } else {
      const match = /^\/api\/pebbles\/([^/]+)(?:\/(logs|start|stop|restart|rollback))?$/.exec(url.pathname);
      if (!match) throw new BedrockError("NOT_FOUND", "Unknown daemon endpoint.", "Use /api/pebbles, /api/deploy, or /api/tokens.");
      const name = match[1]!;
      validateName(name);
      const action = match[2];
      if (request.method === "DELETE" && !action) {
        if (url.searchParams.get("confirm") !== "true") throw new BedrockError("CONFIRM_REQUIRED", "Deleting a pebble removes all code, data, and logs.", "Pass confirm=true, or use bedrock rm <name> --yes.");
        value = db.get(name) ? await releases.delete(name) : { name, deleted: false };
      } else if (request.method === "GET" && action === "logs") {
        releases.record(name);
        supervisor.logs(name).protect(Object.values(await secrets.env(name)));
        if (url.searchParams.get("format") === "json" || url.searchParams.has("q") || url.searchParams.has("since") || url.searchParams.has("cursor")) {
          if (url.searchParams.get("follow") === "true") throw new BedrockError("INVALID_ARGS", "Search cannot be followed.", "Use logs --search without --follow; follow streams new redacted lines.");
          if (!supervisor.telemetry) throw new BedrockError("TELEMETRY_UNAVAILABLE", "Telemetry is not enabled.", "Restart an updated daemon.");
          const page = await supervisor.telemetry.query(telemetryQuery(url, "logs", name));
          for (const row of page.rows) row.text = supervisor.logs(name).redact(row.text);
          return Response.json({ ok: true, value: page }, { headers: { "cache-control": "no-store" } });
        }
        return supervisor.logs(name).response(url.searchParams.get("follow") === "true", request.signal);
      } else if (request.method === "POST" && action === "rollback") value = await releases.rollback(name, url.searchParams.get("force") === "true");
      else if (request.method === "POST" && action && ["start", "stop", "restart"].includes(action)) value = await releases.control(name, action);
      else throw new BedrockError("NOT_FOUND", "Unknown daemon endpoint or method.", "Use GET logs, POST start/stop/restart/rollback, or DELETE with confirm=true.");
    }
    return Response.json({ ok: true, value });
  }
}
