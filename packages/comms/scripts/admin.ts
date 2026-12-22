import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AdminError, invalid, fail } from "./admin-errors";
import { CATALOG, HELP } from "./admin-catalog";
import { cloudflare, capture, type Capture } from "./cloudflare";
import { TokenJournal } from "./admin-tokens";
import { channelSecrets, doctor } from "./admin-doctor";
export { AdminError } from "./admin-errors";
import { CLIENT_PERMISSIONS, INBOUND_PERMISSION, DISCORD_ADMIN_PERMISSIONS } from "../src/permissions";

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Spawn = (command: string[], options: { stdin?: string; cwd?: string }) => Promise<number>;
export interface AdminDeps {
  fetch?: Fetch;
  spawn?: Spawn;
  env?: Env;
  home?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  open?: (url: string) => Promise<void>;
  loginTimeoutMs?: number;
  capture?: Capture;
  paste?: (signal: AbortSignal) => Promise<string>;
  signals?: { on: (name: "SIGINT" | "SIGTERM", listener: () => void) => void; off: (name: "SIGINT" | "SIGTERM", listener: () => void) => void };
}
interface Credentials { daemonUrl: string; commsUrl: string; token: string }
type Flags = Record<string, string | boolean>;
const booleanFlags = new Set(["json", "print", "wrangler", "external", "no-external", "help", "discard", "check", "apply", "check-cloudflare", "paste"]);
const valueFlags = new Set(["display", "sender", "channels", "rate-hour", "rate-day", "secret-to", "secret-name", "email", "poke", "ntfy", "label", "quiet-start", "quiet-end", "quiet-tz", "quiet", "body-days", "row-days", "high", "normal", "low", "output", "callback-port", "expires", "channel", "owner-name"]);
function parseArgs(argv: string[]) {
  const words: string[] = [], flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    const [key, ...tail] = arg.slice(2).split("=");
    if (Object.hasOwn(flags, key!)) invalid(`Duplicate flag --${key}.`);
    if (booleanFlags.has(key!)) {
      if (tail.length) invalid(`--${key} takes no value.`);
      flags[key!] = true;
    } else if (valueFlags.has(key!)) {
      const value = tail.length ? tail.join("=") : argv[++i];
      if (value === undefined || value.startsWith("--")) invalid(`--${key} needs a value.`);
      flags[key!] = value;
    } else invalid(`Unknown flag --${key}.`);
  }
  return { words, flags };
}
const textFlag = (flags: Flags, name: string) => typeof flags[name] === "string" ? flags[name] as string : undefined;
const onOff = (value: string) => value === "on" ? true : value === "off" ? false : invalid("Use on or off.");
const positive = (value: string) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : invalid("Use a positive integer.");
const channels = (value: string) => {
  const values = value.split(",");
  if (!values.length || values.some(value => !["email", "poke", "ntfy", "discord", "log"].includes(value))) invalid("Use comma-separated channels: email,poke,ntfy,discord,log.");
  return [...new Set(values)];
};
const slug = (value: string) => /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(value) ? value : invalid("Use a lowercase pebble/destination name of 1–32 letters, digits or hyphens.");
function origin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return invalid("Use an absolute HTTP(S) origin for daemon and comms URLs."); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname.endsWith(".localhost");
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || !(url.protocol === "https:" || url.protocol === "http:" && local))
    invalid("Use an HTTPS origin (HTTP is allowed only on localhost), without credentials or a path.");
  return url.origin;
}
const configPath = (env: Env, home: string) => join(env.XDG_CONFIG_HOME || join(home, ".config"), "comms/admin.json");
async function readJson(path: string) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return fail("INVALID_CONFIG", "Could not read the comms configuration.", "Fix the JSON configuration or run bun run admin login with explicit URL environment variables.");
  }
}
async function saveCredentials(path: string, credentials: Credentials) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(credentials) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
    await chmod(path, 0o600);
  } finally { await rm(temporary, { force: true }); }
}
const spawn: Spawn = async (command, options) => {
  const child = Bun.spawn(command, { cwd: options.cwd, stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]), stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => child.kill(), 60_000);
  try { return await child.exited; } finally { clearTimeout(timer); }
};

/** Never include raw response bodies, fetch exceptions, or subprocess output in diagnostics. */
async function request(fetcher: Fetch, base: string, path: string, token: string | undefined, method = "GET", body?: unknown, envelope = true): Promise<any> {
  let response: Response;
  try {
    const target = new URL(path, base), headers: Record<string, string> = { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" };
    // Linux does not always resolve *.localhost. Preserve Bedrock's virtual host while using loopback.
    if (target.hostname.endsWith(".localhost")) { headers.host = target.host; target.hostname = "127.0.0.1"; }
    response = await fetcher(target.toString(), { method, headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), credentials: "omit", redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch { throw new AdminError("NETWORK_ERROR", "Could not reach the daemon or comms.", "Check BEDROCK_API_URL, COMMS_URL and connectivity, then retry.", {}, true); }
  let data: any;
  try { data = await response.json(); } catch { throw new AdminError("BAD_RESPONSE", "The server returned invalid JSON.", "Check the daemon/comms URLs and server logs.", {}, true); }
  if (envelope && data?.ok === false && typeof data.error?.code === "string" && typeof data.error?.message === "string" && typeof data.error?.hint === "string")
    throw new AdminError(data.error.code, data.error.message, data.error.hint, {}, response.status >= 500);
  if (!response.ok || envelope && data?.ok !== true) throw new AdminError("BAD_RESPONSE", `The server returned an unexpected response (HTTP ${response.status}).`, "Check server logs and retry.", {}, true);
  return envelope ? data.value : data;
}
export function loginCallback(state: string, complete: (token: string) => void) {
  let consumed = false;
  return (request: Request) => {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/callback") return new Response("Not found", { status: 404 });
    if (consumed || url.searchParams.get("state") !== state || !/^br_[a-f0-9]{64}$/.test(url.searchParams.get("token") ?? ""))
      return new Response("Invalid login callback. Run bun run admin login again.", { status: 400 });
    consumed = true;
    complete(url.searchParams.get("token")!);
    return new Response("comms CLI authorized. You can close this tab.", { headers: { "content-type": "text/plain", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'" } });
  };
}
async function readPaste(signal: AbortSignal): Promise<string> {
  const input = process.stdin, wasRaw = input.isRaw;
  if (input.isTTY) input.setRawMode(true);
  return new Promise((resolve, reject) => {
    let buffer = "";
    const cleanup = () => {
      input.off("data", data); input.off("end", end); signal.removeEventListener("abort", abort);
      if (input.isTTY) input.setRawMode(!!wasRaw);
      input.pause();
    };
    const done = () => { cleanup(); resolve(buffer); };
    const abort = () => { cleanup(); reject(new AdminError("LOGIN_CANCELLED", "Login input was cancelled.", "Run login --paste again when ready.")); };
    const end = () => buffer ? done() : abort();
    const data = (chunk: Buffer) => {
      const text = chunk.toString();
      if (text.includes("\u0003") || text.includes("\u0004")) return abort();
      buffer += text.split(/[\r\n]/, 1)[0];
      if (buffer.length > 8192) return abort();
      if (/[\r\n]/.test(text)) done();
    };
    input.on("data", data); input.on("end", end); signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort(); else input.resume();
  });
}

async function ntfySubscription(flags: Flags, env: Env, home: string) {
  const file = textFlag(flags, "output");
  if (!file || Object.keys(flags).some(key => !["output", "json"].includes(key))) invalid("ntfy subscription requires --output <new-file> and optionally --json.");
  // Deliberately local, explicit opt-in: the daemon exposes names only, never values.
  const secrets = await readJson(join(env.BEDROCK_HOME || join(home, ".bedrock"), "pebbles/comms/secrets.json"));
  const topic = secrets?.NTFY_TOPIC?.value;
  if (typeof topic !== "string" || !topic) fail("NTFY_UNCONFIGURED", "The local comms secret store has no NTFY_TOPIC.", "Run this explicit command on the server with BEDROCK_HOME set to its Bedrock directory and configure NTFY_TOPIC first.");
  let base: URL;
  try { base = new URL(secrets?.NTFY_URL?.value || "https://ntfy.sh"); } catch { return fail("INVALID_CONFIG", "NTFY_URL is invalid.", "Configure an absolute HTTP(S) ntfy server URL."); }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    fail("INVALID_CONFIG", "NTFY_URL is invalid.", "Use an HTTP(S) ntfy server URL without credentials, query or fragment.");
  const url = `${base.toString().replace(/\/+$/, "")}/${encodeURIComponent(topic)}`;
  try { await writeFile(resolve(file!), JSON.stringify({ url, topic }, null, 2) + "\n", { mode: 0o600, flag: "wx" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("OUTPUT_EXISTS", "The output file already exists.", "Choose a new private output path; existing files are never overwritten.");
    fail("OUTPUT_FAILED", "Could not write the subscription file.", "Choose a writable private directory and a new file path.");
  }
  return { output: resolve(file!), hint: "Subscription saved in a new 0600 file. Import it on the phone; keep it private. Self-hosted ntfy may also require separate authentication." };
}

const needs = (name: string): string => fail("NOT_CONFIGURED", `${name} is not set and no local daemon was found.`, `Set ${name}, or run bun run admin login on the server.`);

async function login(deps: AdminDeps, env: Env, home: string, fetcher: Fetch, spawnProcess: Spawn, flags: Flags) {
  const saved = await readJson(configPath(env, home));
  const local = await readJson(join(env.BEDROCK_HOME || join(home, ".bedrock"), "daemon.json"));
  const daemonUrl = origin(env.BEDROCK_API_URL || saved?.daemonUrl || (local?.port ? `http://bedrock.localhost:${local.port}` : needs("BEDROCK_API_URL")));
  const daemon = new URL(daemonUrl);
  const localDaemon = daemon.hostname.endsWith(".localhost") || daemon.hostname === "127.0.0.1" || daemon.hostname === "localhost";
  const authorizeOrigin = localDaemon && local?.domain && local.domain !== "localhost" ? origin(`https://bedrock.${local.domain}`) : daemonUrl;
  const domain = localDaemon ? local?.domain : daemon.hostname.replace(/^bedrock\./, "");
  const commsUrl = origin(env.COMMS_URL || saved?.commsUrl || (domain && domain !== "localhost" ? `https://comms.${domain}` : local?.port ? `http://comms.localhost:${local.port}` : needs("COMMS_URL")));
  const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  let complete!: (token: string) => void;
  const result = new Promise<string>(resolve => { complete = resolve; });
  const callback = loginCallback(state, complete);
  const server = Bun.serve({ hostname: "127.0.0.1", port: flags["callback-port"] ? positive(textFlag(flags, "callback-port")!) : 0, fetch: callback });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const authorize = new URL("/cli-login", authorizeOrigin);
    authorize.searchParams.set("port", String(server.port)); authorize.searchParams.set("state", state); authorize.searchParams.set("hostname", hostname());
    // stderr keeps --json stdout a single envelope. This URL contains a nonce, never a token.
    (deps.err ?? console.error)(`Authorize comms: ${authorize}`);
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AdminError("LOGIN_TIMEOUT", "Login timed out.", "Run bun run admin login and authorize within five minutes. On a remote server, forward the printed callback port over SSH to your browser's localhost.")), deps.loginTimeoutMs ?? 300_000); });
    const open = async () => {
      if (deps.open) return deps.open(authorize.toString());
      for (const executable of ["xdg-open", "wslview"]) {
        try { if (await spawnProcess([executable, authorize.toString()], {}) === 0) return; } catch { /* The URL is already printed. */ }
      }
    };
    // Browser launch must not delay timeout or an already-arrived callback.
    void open().catch(() => {});
    const pasteAbort = new AbortController();
    let unscoped: string;
    try {
      const pasted = flags.paste ? (async () => {
        (deps.err ?? console.error)("Paste the final http://127.0.0.1 callback URL into stdin (contains a credential; input is hidden).");
        const raw = await (deps.paste ?? readPaste)(pasteAbort.signal);
        let url: URL;
        try { url = new URL(raw.trim()); } catch { return invalid("Paste a complete callback URL."); }
        if (url.origin !== new URL(`http://127.0.0.1:${server.port}`).origin || url.pathname !== "/callback" || url.hash || url.username || url.password)
          invalid("Paste the final callback URL for the printed callback port.");
        if (callback(new Request(url)).status !== 200) invalid("Callback state or token is invalid; run login again.");
        return result;
      })() : result;
      unscoped = await Promise.race([result, pasted, timeout]);
    } finally { pasteAbort.abort(); }
    try {
      const created = await request(fetcher, daemonUrl, "/api/tokens", unscoped, "POST", { name: "comms admin", scope: { pebbles: ["comms"], actions: ["deploy", "lifecycle", "logs", "secrets", "status", "service-tokens"] } });
      if (!/^br_[a-f0-9]{64}$/.test(created?.token)) fail("BAD_RESPONSE", "The daemon did not return a deploy token.", "Check the Bedrock version and retry login.");
      try { await saveCredentials(configPath(env, home), { daemonUrl, commsUrl, token: created.token }); }
      catch (error) {
        // Do not orphan a scoped credential if the private configuration cannot be saved.
        const id = new Bun.CryptoHasher("sha256").update(created.token).digest("hex");
        await request(fetcher, daemonUrl, `/api/tokens/${id}`, unscoped, "DELETE");
        throw error;
      }
    } finally {
      // This endpoint revokes the full-access login credential, not the newly saved scoped token.
      try { await request(fetcher, daemonUrl, "/api/tokens/current", unscoped, "DELETE"); }
      catch {
        const id = new Bun.CryptoHasher("sha256").update(unscoped).digest("hex");
        fail("LOGIN_CLEANUP_FAILED", "Could not confirm revocation of the full-access login token.", `Revoke deploy token ${id} with a creator credential using bedrock token revoke, then retry login.`);
      }
    }
    return { authenticated: true, daemonUrl, commsUrl, credentials: configPath(env, home) };
  } finally { clearTimeout(timer); await server.stop(true); }
}

type Route = (method: "GET" | "POST", path: string, body?: unknown) => Promise<any>;
interface Plan { grants: string[]; run: (call: (kind: "query" | "mutation", name: string, args?: unknown) => Promise<any>, credentials: Credentials, route: Route) => Promise<unknown> }
function plan(words: string[], flags: Flags, fetcher: Fetch, spawnProcess: Spawn, env: Env, captureProcess: Capture): Plan {
  const cf = () => cloudflare(env, fetcher, captureProcess);
  const [command, action, name] = words;
  const allowed = (n: number, names: string[] = []) => {
    if (words.length !== n) invalid("Incorrect command arguments.");
    for (const key of Object.keys(flags)) if (key !== "json" && !names.includes(key)) invalid(`--${key} does not apply to this command.`);
  };
  const simple = (kind: "query" | "mutation", fn: string, args: unknown = null): Plan => ({ grants: [`${kind}:${fn}`], run: call => call(kind, fn, args) });
  const tokenFlags = ["secret-to", "secret-name", "print", "discard"];
  const mint = (fn: string, args: Record<string, unknown>, permissions: string[]): Plan => {
    if ([flags["secret-to"], flags.wrangler, flags.print, flags.discard].filter(Boolean).length !== 1)
      invalid("Choose exactly one token delivery: --secret-to, --wrangler (inbound only), --print, or --discard.");
    return { grants: [`mutation:${fn}`], run: async (call, credentials) => {
    const fresh = await request(fetcher, credentials.daemonUrl, "/api/pebbles/comms/service-tokens", credentials.token, "POST", { name: fn === "createInboundToken" ? "comms inbound email" : `comms client: ${args.name}`, permissions });
    let committed: boolean | "unknown" = false;
    let sent = false;
    try {
      if (typeof fresh?.id !== "string" || typeof fresh?.token !== "string") fail("BAD_RESPONSE", "The daemon did not return a service token.", "Check the daemon version and retry.");
      let result: any;
      sent = true;
      committed = "unknown";
      try {
        result = await call("mutation", fn, { ...args, tokenId: fresh.id });
        committed = true;
      } catch (error) {
        if (error instanceof AdminError && !error.uncertain) { committed = false; throw error; }
        // A successful client read proves this exact fresh token was linked. A failed read
        // cannot prove non-linkage: the mutation may still be executing or be rotated again.
        if (fn !== "createInboundToken") {
          try {
            await request(fetcher, credentials.commsUrl, "/api/v1/destinations", fresh.token);
            committed = true; result = {};
          } catch { /* Preserve the token if linkage remains uncertain. */ }
        }
        if (committed !== true) throw new AdminError("LINK_OUTCOME_UNKNOWN", "The link response was lost; the fresh token may be active.",
          "Do not revoke this token until linkage is confirmed. Client reads can confirm a client token; inboundTokenConfigured alone cannot identify an inbound token. Inspect owner linkage, then rotate with a delivery flag.",
          { committed, tokenId: fresh.id, next_action: "Confirm this exact token id's linkage with the owner before revocation or rotation; raw token is not retained." });
      }
      const delivered: string[] = [];
      const pebble = textFlag(flags, "secret-to");
      if (pebble) {
        const secretName = textFlag(flags, "secret-name") || "COMMS_TOKEN";
        try {
          await request(fetcher, credentials.daemonUrl, `/api/pebbles/${pebble}/secrets`, credentials.token, "PUT", { set: { [secretName]: fresh.token }, restart: true });
        } catch (error) {
          if (!(error instanceof AdminError) || error.code !== "FORBIDDEN") throw error;
          let code: number;
          try { code = await spawnProcess(["bedrock", "secrets", "set", pebble, secretName, "--restart"], { stdin: fresh.token }); }
          catch { code = -1; }
          if (code !== 0) fail("SECRET_DELIVERY_FAILED", "The token was linked, but storing the client secret failed.", "Check local bedrock secrets access, then rotate again with --secret-to or --print.");
        }
        delivered.push(`${pebble}:${secretName}`);
      }
      if (flags.wrangler) {
        let code: number;
        try { code = await spawnProcess(["bunx", "wrangler", "secret", "put", "COMMS_INBOUND_TOKEN"], { stdin: fresh.token, cwd: resolve(import.meta.dir, "../worker") }); }
        catch { code = -1; }
        if (code !== 0) fail("SECRET_DELIVERY_FAILED", "The inbound token was linked, but Wrangler failed.", "Check worker/ Wrangler authentication, then run inbound-token --wrangler again.");
        delivered.push("worker:COMMS_INBOUND_TOKEN");
      }
      const { token: _hidden, ...metadata } = result;
      return { ...metadata, tokenId: fresh.id, committed, delivered, next_action: flags.discard ? "Raw token deliberately discarded; rotate with a delivery flag when needed." : "Token linked and delivered.",
        ...(flags.print ? { token: fresh.token } : {}),
        ...(fn === "registerClient" ? { hint: "Run bun run admin cloudflare sync-routes --check, then --apply when authorized, to enable replies for this client." } : {}) };
    } catch (error) {
      const typed = error instanceof AdminError ? error : new AdminError("MINT_FAILED", "Token minting or delivery failed.", "Inspect linkage before retrying with an explicit delivery flag.");
      throw new AdminError(typed.code, typed.message, typed.hint, { committed, tokenId: fresh?.id,
        next_action: committed === true ? "Token linked; fix delivery access, then rotate with a delivery flag." : committed === false ? "Link did not commit; retry with an explicit delivery flag." : "Confirm exact linkage with the owner before revocation or rotation.", ...typed.recovery }, typed.uncertain);
    } finally {
      if ((!sent || committed === false) && typeof fresh?.id === "string") await request(fetcher, credentials.daemonUrl, `/api/pebbles/comms/service-tokens/${encodeURIComponent(fresh.id)}`, credentials.token, "DELETE");
    }
  } }; };
  // Validate delivery arguments before creating any tokens or changing server state.
  if (flags["secret-to"]) slug(textFlag(flags, "secret-to")!);
  if (flags["secret-name"] && (!flags["secret-to"] || !/^[A-Z][A-Z0-9_]{0,63}$/.test(textFlag(flags, "secret-name")!))) invalid("--secret-name requires --secret-to and an uppercase secret name.");
  switch (command) {
    case "tokens":
      if (action !== "prune") invalid("Use tokens prune [--apply].");
      allowed(2, ["apply"]);
      return { grants: [], run: async () => null };
    case "status":
      allowed(1);
      return { grants: ["query:overview", "query:settings"], run: async (call, credentials) => {
        const results = await Promise.allSettled([call("query", "overview"), call("query", "settings"),
          request(fetcher, credentials.commsUrl, "/health", undefined, "GET", undefined, false),
          request(fetcher, credentials.daemonUrl, "/api/pebbles/comms/secrets", credentials.token)]);
        for (const result of results) if (result.status === "rejected") throw result.reason;
        const [overview, settings, health, secrets] = results.map(result => (result as PromiseFulfilledResult<any>).value);
        const present = new Set(secrets.secrets.map((secret: { name: string }) => secret.name));
        return { health, overview, settings, ...channelSecrets([...present] as string[]), inboundTokenConfigured: settings.inboundTokenConfigured };
      } };
    case "doctor":
      allowed(1);
      return { grants: ["query:settings", "query:clients", "query:destinations", DISCORD_ADMIN_PERMISSIONS[0]!], run: (call, credentials, route) => doctor({
        discord: () => route("GET", "/api/v1/admin/discord"),
        call: name => call("query", name), cf: cf(), fetch: fetcher, workerUrl: env.COMMS_MAIL_RELAY_URL,
        health: () => request(fetcher, credentials.commsUrl, "/health", undefined, "GET", undefined, false),
        secrets: async () => (await request(fetcher, credentials.daemonUrl, "/api/pebbles/comms/secrets", credentials.token)).secrets.map((secret: { name: string }) => secret.name),
      }) };
    case "discord":
      if (action !== "setup") invalid("Use discord setup [--check|--apply].");
      allowed(2, ["check", "apply"]);
      if (flags.check && flags.apply) invalid("Choose --check or --apply.");
      return { grants: flags.apply ? [...DISCORD_ADMIN_PERMISSIONS] : [DISCORD_ADMIN_PERMISSIONS[0]!],
        run: (_call, _credentials, route) => flags.apply ? route("POST", "/api/v1/admin/discord/setup") : route("GET", "/api/v1/admin/discord") };
    case "cloudflare":
      if (action !== "sync-routes") invalid("Use cloudflare sync-routes [--check|--apply].");
      allowed(2, ["check", "apply"]);
      if (flags.check && flags.apply) invalid("Choose --check or --apply.");
      return { grants: ["query:clients"], run: async call => cf().syncRoutes(await call("query", "clients"), !!flags.apply) };
    case "overview": case "clients": case "destinations": allowed(1); return simple("query", command);
    case "client": {
      if (!name) invalid("A client name is required.");
      slug(name!);
      const changes: Record<string, unknown> = {};
      for (const [flag, field] of [["display", "displayName"], ["sender", "senderLocalPart"], ["channels", "allowedChannels"], ["rate-hour", "ratePerHour"], ["rate-day", "ratePerDay"]]) {
        const value = textFlag(flags, flag!);
        if (value !== undefined) changes[field!] = flag === "channels" ? channels(value) : flag!.startsWith("rate-") ? positive(value) : value;
      }
      if (flags.external && flags["no-external"]) invalid("Choose --external or --no-external.");
      if (flags.external || flags["no-external"]) changes.allowExternalRecipients = !!flags.external;
      if (action === "register") {
        allowed(3, ["display", "sender", "external", "channels", "rate-hour", "rate-day", ...tokenFlags]);
        if (!textFlag(flags, "display")?.trim()) invalid("Client registration requires --display.");
        return mint("registerClient", { name, ...changes }, CLIENT_PERMISSIONS);
      }
      if (action === "rotate") { allowed(3, tokenFlags); return mint("rotateClientToken", { name }, CLIENT_PERMISSIONS); }
      if (action === "revoke") { allowed(3); return { grants: ["mutation:revokeClient"], run: async call => ({ ...await call("mutation", "revokeClient", { name }), hint: "Run bun run admin cloudflare sync-routes --check, then --apply when authorized, to remove revoked client routes." }) }; }
      if (action === "update") { allowed(3, ["display", "external", "no-external", "channels", "rate-hour", "rate-day"]); return simple("mutation", "updateClient", { name, ...changes }); }
      return invalid("Use client register, rotate, revoke or update.");
    }
    case "inbound-token": allowed(1, [...tokenFlags, "wrangler"]); return mint("createInboundToken", {}, [INBOUND_PERMISSION]);
    case "destination":
      if (!name) invalid("A destination id is required.");
      if (action === "invite-revoke") {
        allowed(3);
        if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(name!)) invalid("Use the invite id returned by destination invites.");
        return simple("mutation", "revokeInvite", { id: name });
      }
      slug(name!);
      if (action === "invite") {
        allowed(3, ["channels", "label", "expires"]);
        if (textFlag(flags, "channels") !== "discord") invalid("destination invite requires --channels discord.");
        const label = textFlag(flags, "label")?.trim();
        if (label !== undefined && (!label || label.length > 64)) invalid("Use a label of 1–64 characters.");
        const expires = textFlag(flags, "expires");
        let expiresInMs: number | undefined;
        if (expires !== undefined) {
          const match = /^(\d+)(m|h|d)$/.exec(expires);
          if (!match) invalid("Use --expires <N>(m|h|d), between 10m and 30d.");
          expiresInMs = Number(match![1]) * ({ m: 60_000, h: 3_600_000, d: 86_400_000 }[match![2]!]!);
          if (!Number.isSafeInteger(expiresInMs) || expiresInMs < 600_000 || expiresInMs > 30 * 86_400_000) invalid("Use an expiry between 10m and 30d.");
        }
        return simple("mutation", "createInvite", { destination: name, channels: ["discord"], ...(label === undefined ? {} : { label }), ...(expiresInMs === undefined ? {} : { expiresInMs }) });
      }
      if (action === "invites") { allowed(3); return simple("query", "invites", { destination: name }); }
      if (action === "unlink") {
        allowed(3, ["channel"]);
        if (textFlag(flags, "channel") !== "discord") invalid("destination unlink requires --channel discord.");
        return simple("mutation", "unlinkDestination", { id: name, channel: "discord" });
      }
      if (action === "verify") {
        allowed(3, ["check-cloudflare"]);
        if (!flags["check-cloudflare"]) invalid("destination verify requires --check-cloudflare.");
        return { grants: ["query:destinations", "mutation:markEmailVerified"], run: async call => {
          const destination = (await call("query", "destinations")).find((row: { id: string }) => row.id === name);
          if (!destination?.email) fail("NO_EMAIL", "This destination has no email address.", "Set the destination email, verify it in Cloudflare, then retry.");
          const addresses = await cf().addresses();
          if (!addresses.some(address => address.email.toLowerCase() === destination.email.toLowerCase() && !!address.verified))
            fail("EMAIL_NOT_VERIFIED", "Cloudflare does not report this exact address as verified.", "Verify the destination's exact email address in Cloudflare, then retry destination verify --check-cloudflare.");
          // Re-read to avoid applying verification to a concurrent email edit.
          const current = (await call("query", "destinations")).find((row: { id: string }) => row.id === name);
          if (current?.email !== destination.email) fail("DESTINATION_CHANGED", "The destination changed during verification.", "Retry verification for its current address.");
          return call("mutation", "markEmailVerified", { id: name, verified: true });
        } };
      }
      if (action === "verified") { allowed(4); return simple("mutation", "markEmailVerified", { id: name, verified: onOff(words[3]!) }); }
      if (action !== "set") return invalid("Use destination set, verify, verified, invite, invites, invite-revoke or unlink.");
      allowed(3, ["email", "poke", "ntfy", "label"]);
      return { grants: ["query:destinations", "mutation:upsertDestination"], run: async call => {
        const existing = (await call("query", "destinations")).find((row: { id: string }) => row.id === name);
        return call("mutation", "upsertDestination", { id: name, label: textFlag(flags, "label") ?? existing?.label ?? name,
          email: flags.email === "none" ? null : textFlag(flags, "email") ?? existing?.email ?? null,
          poke: flags.poke === undefined ? existing?.poke ?? false : onOff(textFlag(flags, "poke")!),
          ntfy: flags.ntfy === undefined ? existing?.ntfy ?? false : onOff(textFlag(flags, "ntfy")!) });
      } };
    case "settings": {
      const names = ["owner-name", "quiet", "quiet-start", "quiet-end", "quiet-tz", "body-days", "row-days", "high", "normal", "low"];
      allowed(1, names);
      if (!names.some(name => flags[name] !== undefined)) return simple("query", "settings");
      const ownerName = textFlag(flags, "owner-name")?.trim();
      if (ownerName !== undefined && ownerName !== "none" && (!ownerName || ownerName.length > 64)) invalid("Use --owner-name with 1–64 characters, or none to clear it.");
      return { grants: ["query:settings", "mutation:updateSettings"], run: async call => {
        const current = await call("query", "settings");
        const changes: Record<string, unknown> = ownerName === undefined ? {} : { ownerName: ownerName === "none" ? null : ownerName };
        if (["quiet", "quiet-start", "quiet-end", "quiet-tz"].some(key => flags[key] !== undefined)) changes.quiet = { ...current.quiet,
          ...(flags.quiet === undefined ? {} : { enabled: onOff(textFlag(flags, "quiet")!) }),
          ...(flags["quiet-start"] === undefined ? {} : { start: flags["quiet-start"] }), ...(flags["quiet-end"] === undefined ? {} : { end: flags["quiet-end"] }), ...(flags["quiet-tz"] === undefined ? {} : { tz: flags["quiet-tz"] }) };
        if (flags["body-days"] !== undefined || flags["row-days"] !== undefined) changes.retention = { bodyDays: flags["body-days"] === undefined ? current.retention.bodyDays : positive(textFlag(flags, "body-days")!), rowDays: flags["row-days"] === undefined ? current.retention.rowDays : positive(textFlag(flags, "row-days")!) };
        if (["high", "normal", "low"].some(key => flags[key] !== undefined)) changes.routing = { ...current.routing, ...Object.fromEntries(["high", "normal", "low"].filter(key => flags[key] !== undefined).map(key => [key, channels(textFlag(flags, key)!)])) };
        return call("mutation", "updateSettings", changes);
      } };
    }
    case "test": allowed(3); slug(action!); channels(name!); if (name!.includes(",")) invalid("Test one channel at a time."); return simple("mutation", "sendTest", { destination: action, channel: name });
    case "query": case "mutation": {
      if (!action || !/^[A-Za-z][A-Za-z0-9_]*$/.test(action) || words.length > 3) invalid("Supply a function name and optional JSON arguments.");
      allowed(words.length);
      if (["registerClient", "rotateClientToken", "createInboundToken"].includes(action!)) invalid("Use client register/rotate or inbound-token for minting operations.");
      let args: unknown = null;
      try { if (name !== undefined) args = JSON.parse(name); } catch { invalid("Function arguments must be JSON."); }
      return simple(command, action!, args);
    }
    default: return invalid("Unknown command.");
  }
}

function human(value: unknown, indent = ""): string {
  if (value === null || typeof value !== "object") return `${indent}${String(value)}`;
  if (Array.isArray(value)) return value.length ? value.map(item => `${indent}- ${human(item, `${indent}  `).trimStart()}`).join("\n") : `${indent}(none)`;
  return Object.entries(value).map(([key, item]) => item !== null && typeof item === "object"
    ? `${indent}${key}:\n${human(item, `${indent}  `)}` : `${indent}${key}: ${String(item)}`).join("\n") || `${indent}(none)`;
}

export async function runAdmin(argv: string[], deps: AdminDeps = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  const env = deps.env ?? process.env, home = deps.home ?? homedir();
  const fetcher = deps.fetch ?? ((url, init) => fetch(url, init)), spawnProcess = deps.spawn ?? spawn;
  let json = argv.includes("--json");
  try {
    const { words, flags } = parseArgs(argv); json = !!flags.json;
    let value: unknown;
    if (!words.length || words[0] === "help" || words[0] === "describe" || flags.help) value = json ? CATALOG : { help: HELP };
    else if (words[0] === "login") {
      if (words.length !== 1 || Object.keys(flags).some(key => !["json", "callback-port", "paste"].includes(key))) invalid("login accepts --json, --callback-port and --paste.");
      if (flags["callback-port"] && positive(textFlag(flags, "callback-port")!) > 65535) invalid("Callback port must be 1–65535.");
      value = await login(deps, env, home, fetcher, spawnProcess, flags);
    } else if (words[0] === "ntfy") {
      if (words.length !== 2 || words[1] !== "subscription") invalid("Use ntfy subscription --output <new-file>.");
      value = await ntfySubscription(flags, env, home);
    } else {
      const cancellation = new AbortController();
      const interrupted = () => { throw new AdminError("INTERRUPTED", "The command was interrupted.", "Temporary admin cleanup was attempted; run tokens prune to inspect leftovers.", {}, true); };
      const workFetch: Fetch = async (url, init) => {
        if (cancellation.signal.aborted) return interrupted();
        // Finish a mint request to learn its id before cancelling. Lost mint responses
        // cannot be journaled because the daemon cannot list service tokens.
        if (url.endsWith("/service-tokens") && init?.method === "POST" || init?.method === "DELETE") return fetcher(url, init);
        return fetcher(url, { ...init, signal: AbortSignal.any([cancellation.signal, ...(init?.signal ? [init.signal] : [])]) });
      };
      const operation = plan(words, flags, workFetch, spawnProcess, env, deps.capture ?? capture);
      const saved = env.COMMS_ADMIN_TOKEN && env.BEDROCK_API_URL && env.COMMS_URL ? null : await readJson(configPath(env, home));
      const token = env.COMMS_ADMIN_TOKEN || saved?.token;
      if (typeof token !== "string" || !/^br_[a-f0-9]{64}$/.test(token)) fail("LOGIN_REQUIRED", "No valid creator-owned comms admin credential is configured.", "Run bun run admin login, or set COMMS_ADMIN_TOKEN, BEDROCK_API_URL and COMMS_URL.");
      const credentials: Credentials = { token, daemonUrl: origin(env.BEDROCK_API_URL || saved?.daemonUrl || needs("BEDROCK_API_URL")), commsUrl: origin(env.COMMS_URL || saved?.commsUrl || needs("COMMS_URL")) };
      const journal = new TokenJournal(join(dirname(configPath(env, home)), "temporary-tokens"), credentials.daemonUrl);
      const revoke = async (id: string) => { await request(fetcher, credentials.daemonUrl, `/api/pebbles/comms/service-tokens/${encodeURIComponent(id)}`, credentials.token, "DELETE"); };
      if (!operation.grants.length) value = await journal.prune(!!flags.apply, revoke);
      else {
        await journal.prepare();
        const signals = deps.signals ?? process;
        const stop = () => cancellation.abort();
        signals.on("SIGINT", stop); signals.on("SIGTERM", stop);
        let admin: any;
        let operationError: unknown;
        try {
          const name = `comms admin: ${new Date().toISOString()} ${words.slice(0, 2).join(" ")}`;
          admin = await request(fetcher, credentials.daemonUrl, "/api/pebbles/comms/service-tokens", credentials.token, "POST", { name, permissions: operation.grants });
          if (typeof admin?.id === "string") await journal.add(admin.id, name);
          if (typeof admin?.id !== "string" || typeof admin?.token !== "string") fail("BAD_RESPONSE", "The daemon did not return an admin service token.", "Check the Bedrock version and retry.");
          if (cancellation.signal.aborted) interrupted();
          value = await operation.run((kind, fn, args = null) => request(workFetch, credentials.commsUrl, `/_bedrock/${kind === "query" ? "q" : "m"}/${encodeURIComponent(fn)}`, admin.token, "POST", args), credentials, (method, path, body) => request(workFetch, credentials.commsUrl, path, admin.token, method, body));
          if (cancellation.signal.aborted) interrupted();
        } catch (error) { operationError = error; throw error; } finally {
          try {
            if (typeof admin?.id === "string") { await revoke(admin.id); await journal.remove(admin.id); }
          } catch (cleanupError) {
            const primary = operationError instanceof AdminError ? operationError : cleanupError instanceof AdminError ? cleanupError : new AdminError("CLEANUP_FAILED", "Temporary token cleanup failed.", "Run tokens prune to inspect the private journal and retry revocation.");
            const result = value as { committed?: boolean | "unknown"; tokenId?: string } | undefined;
            throw new AdminError(primary.code, primary.message, `${primary.hint} Temporary admin cleanup also failed; preserve the journal and run tokens prune.`,
              { ...(result?.committed === undefined ? {} : { committed: result.committed, tokenId: result.tokenId, next_action: "Token linked; inspect delivery and temporary admin cleanup before rotating." }), ...primary.recovery, temporaryTokenId: admin?.id });
          } finally { signals.off("SIGINT", stop); signals.off("SIGTERM", stop); }
        }
      }
    }
    if (json) out(JSON.stringify({ ok: true, value }));
    else if (value && typeof value === "object" && "help" in value) out(String(value.help));
    else if (words[0] === "destination" && words[1] === "invite") {
      const result = value as { url: string; invite: { expiresAt: number }; destinationCreated: boolean };
      const minutes = Math.max(0, Math.round((result.invite.expiresAt - Date.now()) / 60_000));
      const relative = minutes >= 1440 ? `${Math.round(minutes / 1440)} days` : minutes >= 60 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`;
      out(result.url);
      out(`Expires ${new Date(result.invite.expiresAt).toISOString()} (in ${relative}).`);
      out(`Destination created: ${result.destinationCreated ? "yes" : "no"}.`);
      out(`Send this link to ${textFlag(flags, "label")?.trim() || words[2]}. They click Connect Discord; you'll see the link under destination invites ${words[2]}.`);
    } else out(human(value));
    return ["doctor", "discord"].includes(words[0]!) && (value as { healthy: boolean }).healthy === false ? 1 : 0;
  } catch (error) {
    const typed = error instanceof AdminError ? error : new AdminError("ADMIN_FAILED", "The admin command failed.", "Check local configuration, file permissions and connectivity, then retry.");
    const envelope = { ok: false, error: { code: typed.code, message: typed.message, hint: typed.hint, ...typed.recovery } };
    if (json) out(JSON.stringify(envelope)); else err(`${typed.code}: ${typed.message}\n${typed.hint}${Object.keys(typed.recovery).length ? `\n${human(typed.recovery)}` : ""}`);
    return typed.code === "INVALID_ARGS" ? 2 : 1;
  }
}
if (import.meta.main) process.exitCode = await runAdmin(Bun.argv.slice(2));
