import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loginCallback, runAdmin, type AdminDeps, type Spawn } from "./admin";
import { CLIENT_PERMISSIONS, INBOUND_PERMISSION, DISCORD_ADMIN_PERMISSIONS } from "../src/permissions";

const roots: string[] = [];
async function temporary() { const root = await mkdtemp(join(tmpdir(), "comms-admin-cli-")); roots.push(root); return root; }
afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });
const deployToken = `br_${"a".repeat(64)}`, scopedToken = `br_${"b".repeat(64)}`;
const env = { COMMS_ADMIN_TOKEN: deployToken, BEDROCK_API_URL: "https://bedrock.example.test", COMMS_URL: "https://comms.example.test" };
const settings = { quiet: { enabled: true, start: "23:00", end: "07:30", tz: "Europe/Brussels" }, retention: { bodyDays: 90, rowDays: 365 }, routing: { high: ["poke"], normal: ["poke"], low: ["email"] }, inboundTokenConfigured: true };
const ok = (value: unknown) => Response.json({ ok: true, value });
const discordCheck = { configured: true, app: { id: "123", name: "Comms" }, interactionsEndpoint: { current: "https://comms.example.test/discord/interactions", expected: "https://comms.example.test/discord/interactions" }, checks: [{ name: "bot_token", status: "ok", hint: "Bot accepted." }, { name: "interactions_endpoint", status: "ok", hint: "Endpoint matches." }], healthy: true };
const discordNames = ["DISCORD_BOT_TOKEN", "DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET", "DISCORD_PUBLIC_KEY"];
const denied = (code = "FORBIDDEN") => Response.json({ ok: false, error: { code, message: "Denied", hint: "Fix access and retry." } }, { status: 403 });
interface Call { url: string; method: string; body: any; token: string | null; init?: RequestInit }
async function fixture(options: { fetch?: (call: Call) => Response | undefined | Promise<Response | undefined>; spawn?: Spawn; env?: Record<string, string | undefined> } = {}) {
  const home = await temporary(), calls: Call[] = [], spawns: { command: string[]; options: { stdin?: string; cwd?: string } }[] = [];
  const output: string[] = [], errors: string[] = [];
  let minted = 0;
  const deps: AdminDeps = {
    home, env: { XDG_CONFIG_HOME: home, ...env, ...options.env }, out: line => output.push(line), err: line => errors.push(line),
    fetch: async (url, init) => {
      const call: Call = { url, method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined, token: new Headers(init?.headers).get("authorization"), init };
      calls.push(call);
      const response = await options.fetch?.(call); if (response) return response;
      const path = new URL(url).pathname;
      if (path === "/api/pebbles/comms/service-tokens" && call.method === "POST") { const n = ++minted; return ok({ id: `id-${n}`, token: `brk_raw-${n}` }); }
      if (path.startsWith("/api/pebbles/comms/service-tokens/") && call.method === "DELETE") return ok({ revoked: true });
      if (path === "/api/tokens" && call.method === "POST") return ok({ token: scopedToken });
      if (path === "/api/tokens/current" && call.method === "DELETE") return ok({ revoked: true });
      if (/^\/api\/tokens\/[a-f0-9]{64}$/.test(path) && call.method === "DELETE") return ok({ revoked: true });
      if (path.endsWith("/secrets") && call.method === "PUT") return ok({ secrets: [] });
      if (path === "/api/pebbles/comms/secrets") return ok({ secrets: [{ name: "CF_ACCOUNT_ID" }, { name: "POKE_API_KEY" }] });
      if (path === "/api/v1/admin/discord") return ok(discordCheck);
      if (path === "/health") return Response.json({ service: "comms", state: "degraded" });
      if (path === "/_bedrock/q/overview") return ok({ health: { service: "comms" }, today: {}, failures: [] });
      if (path === "/_bedrock/q/settings") return ok(settings);
      if (path === "/_bedrock/q/clients") return ok([{ name: "chrono", hasToken: true }]);
      if (path === "/_bedrock/q/messages") return ok({ messages: [] });
      if (path === "/_bedrock/q/destinations") return ok([{ id: "me", label: "Me", email: "owner@example.test", poke: true, ntfy: false }]);
      if (path === "/_bedrock/m/registerClient") return ok({ client: { name: call.body.name }, token: null });
      if (["/_bedrock/m/rotateClientToken", "/_bedrock/m/createInboundToken"].includes(path)) return ok({ token: null });
      if (path.startsWith("/_bedrock/m/")) return ok(call.body);
      throw new Error(`Unexpected test fetch: ${path}`);
    },
    capture: async () => { throw new Error("Mock Wrangler capture is required in this test."); },
    spawn: async (command, opts) => { spawns.push({ command, options: opts }); return options.spawn ? options.spawn(command, opts) : 0; },
  };
  return { home, deps, calls, spawns, output, errors, run: async (args: string[]) => {
    const code = await runAdmin(args, deps);
    return { code, json: args.includes("--json") ? JSON.parse(output.at(-1)!) : undefined };
  } };
}
const minted = (f: Awaited<ReturnType<typeof fixture>>) => f.calls.filter(call => call.url.endsWith("/service-tokens") && call.method === "POST");
const revoked = (f: Awaited<ReturnType<typeof fixture>>) => f.calls.filter(call => call.url.includes("/service-tokens/") && call.method === "DELETE");
const rpc = (f: Awaited<ReturnType<typeof fixture>>, name: string) => f.calls.find(call => call.url.endsWith(`/${name}`))!;

test("clients uses only its query grant, bearer JSON null and revokes the temporary credential", async () => {
  const f = await fixture(), result = await f.run(["clients", "--json"]);
  expect(result).toMatchObject({ code: 0, json: { ok: true, value: [{ name: "chrono" }] } });
  expect(minted(f)[0]!.body).toEqual({ name: expect.stringMatching(/^comms admin: \d{4}-.* clients$/), permissions: ["query:clients"] });
  expect(rpc(f, "clients")).toMatchObject({ method: "POST", body: null, token: "Bearer brk_raw-1" });
  expect(rpc(f, "clients").init?.redirect).toBe("error");
  expect(rpc(f, "clients").init?.credentials).toBe("omit");
  expect(revoked(f).map(call => call.url.split("/").at(-1))).toEqual(["id-1"]);
  expect(f.output.join(" ")).not.toContain("brk_");
});

test("failed RPC still revokes its temporary credential and preserves the error envelope", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/clients") ? denied() : undefined });
  expect(await f.run(["clients", "--json"])).toMatchObject({ code: 1, json: { ok: false, error: { code: "FORBIDDEN", hint: "Fix access and retry." } } });
  expect(revoked(f)).toHaveLength(1);
});

test("network and malformed responses never echo response bodies or exception secrets", async () => {
  for (const fetch of [() => { throw new Error("brk_secret"); }, () => new Response("brk_secret", { status: 500 })]) {
    const f = await fixture({ fetch });
    expect((await f.run(["clients", "--json"])).code).toBe(1);
    expect([...f.output, ...f.errors].join(" ")).not.toContain("brk_secret");
  }
});

test("cleanup failures are reported as errors", async () => {
  const f = await fixture({ fetch: call => call.method === "DELETE" ? denied("REVOKE_FAILED") : undefined });
  expect((await f.run(["clients", "--json"])).json.error.code).toBe("REVOKE_FAILED");
});

test("status reports public health, overview, settings, missing required secrets and inbound configuration", async () => {
  const f = await fixture(), result = await f.run(["status", "--json"]);
  expect(result.json.value).toMatchObject({ health: { service: "comms" }, settings, missingSecrets: ["CF_EMAIL_TOKEN", "NTFY_TOPIC"], inboundTokenConfigured: true });
  expect(minted(f)[0]!.body.permissions).toEqual(["query:overview", "query:settings"]);
  expect(rpc(f, "health").token).toBeNull();
  expect(revoked(f)).toHaveLength(1);
});

test("client registration pre-mints exact route grants and links the id, hiding raw tokens by default", async () => {
  const f = await fixture(), result = await f.run(["client", "register", "chrono", "--display", "Chrono", "--sender", "calendar", "--external", "--channels", "email,poke", "--discard", "--json"]);
  expect(result.code).toBe(0);
  expect(minted(f)[0]!.body.permissions).toEqual(["mutation:registerClient"]);
  expect(minted(f)[1]!.body.permissions).toEqual(CLIENT_PERMISSIONS);
  expect(rpc(f, "registerClient").body).toEqual({ name: "chrono", displayName: "Chrono", senderLocalPart: "calendar", allowExternalRecipients: true, allowedChannels: ["email", "poke"], tokenId: "id-2" });
  expect(result.json.value.token).toBeUndefined();
  expect(f.output.join(" ")).not.toContain("brk_");
  expect(revoked(f)).toHaveLength(1);
});

test("explicit --print is required for raw token output in both modes", async () => {
  for (const json of [false, true]) {
    const f = await fixture();
    const result = await f.run(["client", "rotate", "chrono", "--print", ...(json ? ["--json"] : [])]);
    expect(result.code).toBe(0);
    expect(f.output.join(" ")).toContain("brk_raw-2");
    expect(f.output.join(" ")).not.toContain("brk_raw-1");
    if (json) expect(result.json.value.token).toBe("brk_raw-2");
  }
});

test("human output uses readable fields and client update can disable external recipients", async () => {
  const f = await fixture();
  expect((await f.run(["client", "update", "chrono", "--no-external"])).code).toBe(0);
  expect(rpc(f, "updateClient").body).toEqual({ name: "chrono", allowExternalRecipients: false });
  expect(f.output).toEqual(["name: chrono\nallowExternalRecipients: false"]);
});

test("failed linking revokes the fresh client token and the admin credential", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/registerClient") ? denied("INVALID_TOKEN_ID") : undefined });
  expect((await f.run(["client", "register", "chrono", "--display", "Chrono", "--discard", "--json"])).code).toBe(1);
  expect(revoked(f).map(call => call.url.split("/").at(-1))).toEqual(["id-2", "id-1"]);
});

test("fresh mint failure still revokes the admin credential", async () => {
  const f = await fixture({ fetch: call => call.body?.permissions?.[0]?.startsWith("route:") ? denied() : undefined });
  expect((await f.run(["client", "rotate", "chrono", "--discard", "--json"])).code).toBe(1);
  expect(revoked(f)).toHaveLength(1);
});

test("malformed mint responses still clean up every known token id", async () => {
  for (const client of [false, true]) {
    const f = await fixture({ fetch: call => call.method === "POST" && call.url.endsWith("/service-tokens") && (!client || call.body.permissions[0].startsWith("route:")) ? ok({ id: "bad-mint" }) : undefined });
    expect((await f.run(["client", "rotate", "chrono", "--discard", "--json"])).json.error.code).toBe("BAD_RESPONSE");
    expect(revoked(f).map(call => call.url.split("/").at(-1))).toEqual(client ? ["bad-mint", "id-1"] : ["bad-mint"]);
  }
});

test("--secret-to uses daemon secrets API with restart and no token in output", async () => {
  const f = await fixture();
  const result = await f.run(["client", "rotate", "chrono", "--secret-to", "chrono", "--secret-name", "COMMS_KEY", "--json"]);
  const delivery = f.calls.find(call => call.method === "PUT")!;
  expect(delivery).toMatchObject({ url: "https://bedrock.example.test/api/pebbles/chrono/secrets", body: { set: { COMMS_KEY: "brk_raw-2" }, restart: true } });
  expect(result.json.value.delivered).toEqual(["chrono:COMMS_KEY"]);
  expect(f.output.join(" ")).not.toContain("brk_");
  expect(f.spawns).toHaveLength(0);
});

test("comms-only scope falls back to bedrock secrets set with the token only on stdin", async () => {
  const f = await fixture({ fetch: call => call.method === "PUT" ? denied() : undefined });
  expect((await f.run(["client", "rotate", "chrono", "--secret-to", "chrono", "--json"])).code).toBe(0);
  expect(f.spawns).toEqual([{ command: ["bedrock", "secrets", "set", "chrono", "COMMS_TOKEN", "--restart"], options: { stdin: "brk_raw-2" } }]);
  expect(f.output.join(" ")).not.toContain("brk_");
});

test("secret delivery failure reports linked state, keeps client token, and revokes admin", async () => {
  const f = await fixture({ fetch: call => call.method === "PUT" ? denied() : undefined, spawn: async () => 1 });
  const result = await f.run(["client", "rotate", "chrono", "--secret-to", "chrono", "--json"]);
  expect(result.json.error).toMatchObject({ code: "SECRET_DELIVERY_FAILED", hint: expect.stringContaining("rotate") });
  expect(revoked(f).map(call => call.url.split("/").at(-1))).toEqual(["id-1"]);
});

test("inbound --wrangler passes its token on stdin in worker/ and hides it", async () => {
  const f = await fixture(), result = await f.run(["inbound-token", "--wrangler", "--json"]);
  expect(minted(f)[1]!.body.permissions).toEqual([INBOUND_PERMISSION]);
  expect(rpc(f, "createInboundToken").body).toEqual({ tokenId: "id-2" });
  expect(f.spawns[0]!.command).toEqual(["bunx", "wrangler", "secret", "put", "COMMS_INBOUND_TOKEN"]);
  expect(f.spawns[0]!.options).toEqual({ stdin: "brk_raw-2", cwd: join(import.meta.dir, "../worker") });
  expect(result.json.value.delivered).toEqual(["worker:COMMS_INBOUND_TOKEN"]);
  expect(f.output.join(" ")).not.toContain("brk_");
});

test("Wrangler failure has a fix-it hint and still revokes admin", async () => {
  const f = await fixture({ spawn: async () => { throw new Error("brk_secret"); } });
  const result = await f.run(["inbound-token", "--wrangler", "--json"]);
  expect(result.json.error.code).toBe("SECRET_DELIVERY_FAILED");
  expect(f.output.join(" ")).not.toContain("brk_");
  expect(revoked(f)).toHaveLength(1);
});

test("destination set preserves unspecified channels, email and label", async () => {
  const f = await fixture();
  expect((await f.run(["destination", "set", "me", "--ntfy", "on", "--json"])).code).toBe(0);
  expect(minted(f)[0]!.body.permissions).toEqual(["query:destinations", "mutation:upsertDestination"]);
  expect(rpc(f, "upsertDestination").body).toEqual({ id: "me", label: "Me", email: "owner@example.test", poke: true, ntfy: true });
});

test("new destination defaults to id label and supports clearing email", async () => {
  const f = await fixture();
  await f.run(["destination", "set", "new", "--email", "none", "--label", "New", "--json"]);
  expect(rpc(f, "upsertDestination").body).toEqual({ id: "new", label: "New", email: null, poke: false, ntfy: false });
});

test("settings merges quiet, retention and routing patches without resetting other values", async () => {
  const f = await fixture();
  await f.run(["settings", "--quiet-start", "22:00", "--body-days", "30", "--high", "email,poke", "--json"]);
  expect(minted(f)[0]!.body.permissions).toEqual(["query:settings", "mutation:updateSettings"]);
  expect(rpc(f, "updateSettings").body).toEqual({ quiet: { ...settings.quiet, start: "22:00" }, retention: { ...settings.retention, bodyDays: 30 }, routing: { ...settings.routing, high: ["email", "poke"] } });
});

test("all simple commands request only their function grant", async () => {
  for (const [args, grant, body] of [
    [["overview"], "query:overview", null], [["settings"], "query:settings", null], [["destinations"], "query:destinations", null],
    [["client", "revoke", "chrono"], "mutation:revokeClient", { name: "chrono" }],
    [["client", "update", "chrono", "--channels", "email", "--rate-hour", "15"], "mutation:updateClient", { name: "chrono", allowedChannels: ["email"], ratePerHour: 15 }],
    [["destination", "verified", "me", "off"], "mutation:markEmailVerified", { id: "me", verified: false }],
    [["test", "me", "poke"], "mutation:sendTest", { destination: "me", channel: "poke" }],
    [["query", "messages", '{"limit":10}'], "query:messages", { limit: 10 }],
    [["mutation", "cancelDelivery", '{"id":"123"}'], "mutation:cancelDelivery", { id: "123" }],
  ] as const) {
    const f = await fixture(), result = await f.run([...args, "--json"]);
    expect(result.code).toBe(0);
    expect(minted(f)[0]!.body.permissions).toEqual([grant]);
    expect(rpc(f, grant.split(":")[1]!).body).toEqual(body);
  }
});

test("invalid commands, flags and JSON fail before any daemon request", async () => {
  for (const args of [["nonsense"], ["clients", "--wat"], ["client", "register", "chrono"], ["clients", "--print"], ["client", "rotate", "chrono", "--secret-to", "--print"], ["client", "rotate", "chrono", "--secret-to", "../bad"], ["client", "rotate", "chrono", "--secret-name", "NAME"], ["settings", "--quiet-start"], ["test", "me", "poke,email"], ["mutation", "registerClient", "{}"], ["query", "messages", "invalid"], ["clients", "--json", "--json"]]) {
    const f = await fixture(), result = await f.run(args.includes("--json") ? args : [...args, "--json"]);
    expect(result.code).toBe(2);
    expect(result.json.error).toMatchObject({ code: "INVALID_ARGS", hint: expect.any(String) });
    expect(f.calls).toHaveLength(0);
  }
});

test("credentials resolve from a private config file and env overrides win", async () => {
  const f = await fixture({ env: { COMMS_ADMIN_TOKEN: undefined, BEDROCK_API_URL: undefined, COMMS_URL: undefined } });
  await mkdir(join(f.home, "comms"));
  await writeFile(join(f.home, "comms/admin.json"), JSON.stringify({ token: scopedToken, daemonUrl: "https://bedrock.saved.test", commsUrl: "https://comms.saved.test" }));
  expect((await f.run(["clients", "--json"])).code).toBe(0);
  expect(minted(f)[0]!).toMatchObject({ token: `Bearer ${scopedToken}`, url: "https://bedrock.saved.test/api/pebbles/comms/service-tokens" });
  f.deps.env = { ...f.deps.env, ...env };
  expect((await f.run(["clients", "--json"])).code).toBe(0);
  expect(minted(f)[1]!).toMatchObject({ token: `Bearer ${deployToken}`, url: "https://bedrock.example.test/api/pebbles/comms/service-tokens" });
});

test("missing credentials and unsafe origins fail before sending credentials", async () => {
  for (const overrides of [{ COMMS_ADMIN_TOKEN: undefined }, { COMMS_ADMIN_TOKEN: "ownerless" }, { BEDROCK_API_URL: "http://unsafe.test" }, { COMMS_URL: "https://name:secret@comms.test" }]) {
    const f = await fixture({ env: overrides });
    expect((await f.run(["clients", "--json"])).code).not.toBe(0);
    expect(f.calls).toHaveLength(0);
  }
});

test("login callback validates path, method, state, token shape and one-time consumption", () => {
  const tokens: string[] = [], callback = loginCallback("state", token => tokens.push(token));
  expect(callback(new Request("http://localhost/nope")).status).toBe(404);
  expect(callback(new Request(`http://localhost/callback?state=wrong&token=${deployToken}`)).status).toBe(400);
  expect(callback(new Request("http://localhost/callback?state=state&token=bad")).status).toBe(400);
  const valid = new Request(`http://localhost/callback?state=state&token=${deployToken}`);
  expect(callback(valid).status).toBe(200);
  expect(callback(valid).status).toBe(400);
  expect(tokens).toEqual([deployToken]);
});

async function authorize(url: string) {
  const parsed = new URL(url);
  expect(parsed.pathname).toBe("/cli-login"); expect(parsed.searchParams.get("state")).toMatch(/^[a-f0-9]{64}$/);
  // Only local callback I/O; daemon and all subprocesses remain fake.
  const callback = new URL(`http://127.0.0.1:${parsed.searchParams.get("port")}/callback`);
  callback.searchParams.set("state", parsed.searchParams.get("state")!); callback.searchParams.set("token", deployToken);
  expect((await fetch(callback)).status).toBe(200);
}

test("login scopes creator credential, saves URLs/token as 0600 and revokes full-access login token", async () => {
  const f = await fixture(); f.deps.open = authorize;
  const result = await f.run(["login", "--json"]);
  expect(result).toMatchObject({ code: 0, json: { ok: true, value: { authenticated: true } } });
  const saved = JSON.parse(await readFile(join(f.home, "comms/admin.json"), "utf8"));
  expect(saved).toEqual({ token: scopedToken, daemonUrl: env.BEDROCK_API_URL, commsUrl: env.COMMS_URL });
  expect((await stat(join(f.home, "comms/admin.json"))).mode & 0o777).toBe(0o600);
  expect(rpc(f, "tokens").body).toEqual({ name: "comms admin", scope: { pebbles: ["comms"], actions: ["deploy", "lifecycle", "logs", "secrets", "status", "service-tokens"] } });
  expect(f.calls.at(-1)).toMatchObject({ method: "DELETE", token: `Bearer ${deployToken}`, url: `${env.BEDROCK_API_URL}/api/tokens/current` });
  expect([...f.output, ...f.errors].join(" ")).not.toContain(deployToken);
  expect([...f.output, ...f.errors].join(" ")).not.toContain(scopedToken);
});

test("login discovers local daemon config and prints the public authorization URL", async () => {
  const f = await fixture({ env: { BEDROCK_API_URL: undefined, COMMS_URL: undefined } });
  await mkdir(join(f.home, ".bedrock")); await writeFile(join(f.home, ".bedrock/daemon.json"), JSON.stringify({ port: 4567, domain: "example.test" }));
  f.deps.open = async url => { expect(new URL(url).origin).toBe("https://bedrock.example.test"); await authorize(url); };
  expect((await f.run(["login", "--json"])).code).toBe(0);
  expect(f.calls[0]!.url).toBe("http://127.0.0.1:4567/api/tokens");
  expect(new Headers(f.calls[0]!.init?.headers).get("host")).toBe("bedrock.localhost:4567");
  expect(JSON.parse(await readFile(join(f.home, "comms/admin.json"), "utf8")).commsUrl).toBe("https://comms.example.test");
});

test("login scope failure still revokes full-access credential", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/api/tokens") ? denied() : undefined }); f.deps.open = authorize;
  expect((await f.run(["login", "--json"])).code).toBe(1);
  expect(f.calls.at(-1)!.url).toEndWith("/api/tokens/current");
  expect(await Bun.file(join(f.home, "comms/admin.json")).exists()).toBe(false);
});

test("login save failure revokes the new scoped credential and full-access login token", async () => {
  const f = await fixture();
  f.deps.open = async url => { await writeFile(join(f.home, "comms"), "blocked"); await authorize(url); };
  expect((await f.run(["login", "--json"])).code).toBe(1);
  const deletes = f.calls.filter(call => call.method === "DELETE");
  const scopedId = new Bun.CryptoHasher("sha256").update(scopedToken).digest("hex");
  expect(deletes.map(call => new URL(call.url).pathname)).toEqual([`/api/tokens/${scopedId}`, "/api/tokens/current"]);
  expect(deletes.every(call => call.token === `Bearer ${deployToken}`)).toBe(true);
});

test("failed login-token cleanup identifies the token hash without exposing raw credentials", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/api/tokens/current") ? denied() : undefined }); f.deps.open = authorize;
  const result = await f.run(["login", "--json"]);
  expect(result.json.error).toMatchObject({ code: "LOGIN_CLEANUP_FAILED", hint: expect.stringContaining("bedrock token revoke") });
  expect([...f.output, ...f.errors].join(" ")).not.toContain(deployToken);
});

test("login times out and attempts browser launch without contacting the daemon", async () => {
  const f = await fixture({ spawn: async () => 1 }); f.deps.loginTimeoutMs = 25;
  const result = await f.run(["login", "--json"]);
  expect(result.json.error.code).toBe("LOGIN_TIMEOUT");
  expect(f.spawns.map(spawn => spawn.command[0])).toEqual(["xdg-open", "wslview"]);
  expect(f.calls).toHaveLength(0);
});

test("mint commands require one explicit delivery choice before touching the daemon", async () => {
  for (const args of [["client", "register", "new", "--display", "New"], ["client", "rotate", "chrono"], ["inbound-token"], ["inbound-token", "--wrangler", "--print"], ["client", "rotate", "chrono", "--print", "--discard"]]) {
    const f = await fixture(); const result = await f.run([...args, "--json"]);
    expect(result.code).toBe(2); expect(f.calls).toHaveLength(0); expect(result.json.error.hint).toContain("describe");
  }
});
test("a lost client link response is reconciled by an authenticated client read before delivery", async () => {
  const f = await fixture({ fetch: call => {
    if (call.url.endsWith("/rotateClientToken")) throw new Error("response lost brk_secret");
    if (call.url.endsWith("/api/v1/destinations")) return ok({ destinations: [] });
  } });
  const result = await f.run(["client", "rotate", "chrono", "--secret-to", "chrono", "--json"]);
  expect(result).toMatchObject({ code: 0, json: { value: { committed: true, delivered: ["chrono:COMMS_TOKEN"] } } });
  expect(f.calls.find(call => call.url.endsWith("/api/v1/destinations"))?.token).toBe("Bearer brk_raw-2");
  expect(revoked(f).map(call => call.url.split("/").at(-1))).toEqual(["id-1"]);
  expect(f.output.join(" ")).not.toContain("brk_");
});
test("uncertain client and inbound linkage preserves the fresh token and returns structured recovery", async () => {
  for (const args of [["client", "rotate", "chrono", "--discard"], ["inbound-token", "--discard"]]) {
    const f = await fixture({ fetch: call => {
      if (call.url.endsWith("/rotateClientToken") || call.url.endsWith("/createInboundToken") || call.url.endsWith("/api/v1/destinations")) throw new Error("response lost brk_secret");
      return undefined;
    } });
    const result = await f.run([...args, "--json"]);
    expect(result).toMatchObject({ code: 1, json: { error: { code: "LINK_OUTCOME_UNKNOWN", committed: "unknown", tokenId: "id-2", next_action: expect.any(String) } } });
    expect(revoked(f).map(call => call.url.split("/").at(-1))).toEqual(["id-1"]);
    expect(f.calls.some(call => call.url.endsWith("/settings"))).toBe(false);
    expect(f.output.join(" ")).not.toContain("brk_");
  }
});
test("explicit server rejection reports committed false; failed delivery reports committed true", async () => {
  const rejected = await fixture({ fetch: call => call.url.endsWith("/registerClient") ? denied("INVALID_TOKEN_ID") : undefined });
  expect((await rejected.run(["client", "register", "new", "--display", "New", "--discard", "--json"])).json.error).toMatchObject({ committed: false, next_action: expect.any(String) });
  const delivered = await fixture({ fetch: call => call.method === "PUT" ? denied() : undefined, spawn: async () => 1 });
  expect((await delivered.run(["client", "rotate", "chrono", "--secret-to", "chrono", "--json"])).json.error).toMatchObject({ committed: true, next_action: expect.stringContaining("rotate") });
});
test("status detects complete relay alternative and REST takes precedence", async () => {
  for (const rest of [false, true]) {
    const names = ["COMMS_MAIL_RELAY_URL", "COMMS_MAIL_RELAY_TOKEN", "POKE_API_KEY", "NTFY_TOPIC", ...(rest ? ["CF_ACCOUNT_ID", "CF_EMAIL_TOKEN"] : [])];
    const f = await fixture({ fetch: call => call.method === "GET" && call.url.endsWith("/secrets") ? ok({ secrets: names.map(name => ({ name })) }) : undefined });
    expect((await f.run(["status", "--json"])).json.value).toMatchObject({ missingSecrets: [], email: { transport: rest ? "rest" : "relay" } });
  }
});
test("describe and help --json provide the same structured catalogue without credentials or minting", async () => {
  const f = await fixture({ env: { COMMS_ADMIN_TOKEN: undefined } });
  const describe = await f.run(["describe", "--json"]), help = await f.run(["help", "--json"]);
  expect(help.json).toEqual(describe.json); expect(describe.json.value.exitCodes).toHaveProperty("2");
  expect(describe.json.value.commands.find((entry: any) => entry.command === "client register").flags).toContain("--rate-day <N>");
  expect(f.calls).toHaveLength(0);
});
test("ntfy subscription explicitly reads the local store into a new 0600 file without printing URL or topic", async () => {
  const f = await fixture(); const bedrockHome = join(f.home, "isolated-bedrock");
  await mkdir(join(bedrockHome, "pebbles/comms"), { recursive: true });
  await writeFile(join(bedrockHome, "pebbles/comms/secrets.json"), JSON.stringify({ NTFY_TOPIC: { value: "private-ntfy-topic", updatedAt: 1 }, NTFY_URL: { value: "https://ntfy.example.test" } }));
  f.deps.env = { BEDROCK_HOME: bedrockHome };
  const output = join(f.home, "phone.json");
  expect((await f.run(["ntfy", "subscription", "--output", output, "--json"])).code).toBe(0);
  expect(JSON.parse(await readFile(output, "utf8"))).toEqual({ url: "https://ntfy.example.test/private-ntfy-topic", topic: "private-ntfy-topic" });
  expect((await stat(output)).mode & 0o777).toBe(0o600);
  expect((await f.run(["ntfy", "subscription", "--output", output, "--json"])).json.error.code).toBe("OUTPUT_EXISTS");
  expect(f.output.join(" ")).not.toContain("private-ntfy-topic"); expect(f.calls).toHaveLength(0);
});
async function callbackUrl(authorize: string) {
  const url = new URL(authorize); const callback = new URL(`http://127.0.0.1:${url.searchParams.get("port")}/callback`);
  callback.searchParams.set("state", url.searchParams.get("state")!); callback.searchParams.set("token", deployToken); return callback;
}
test("login --paste accepts a state-validated final callback URL without making a callback request", async () => {
  const f = await fixture(); let authorize!: string;
  f.deps.open = async url => { authorize = url; };
  f.deps.paste = async () => (await callbackUrl(authorize)).toString();
  const result = await f.run(["login", "--paste", "--json"]);
  expect(result.code).toBe(0); expect(f.output.join(" ")).not.toContain(deployToken); expect(f.errors.join(" ")).not.toContain(deployToken);
});
test("login --paste rejects foreign origin, port and state without daemon I/O", async () => {
  for (const change of [(url: URL) => url.hostname = "evil.test", (url: URL) => url.port = "1", (url: URL) => url.searchParams.set("state", "wrong")]) {
    const f = await fixture(); let authorize!: string;
    f.deps.open = async url => { authorize = url; };
    f.deps.paste = async () => { const url = await callbackUrl(authorize); change(url); return url.toString(); };
    expect((await f.run(["login", "--paste", "--json"])).code).toBe(2); expect(f.calls).toHaveLength(0);
  }
});
test("login --callback-port validates the port and uses the chosen local callback listener", async () => {
  const f = await fixture(); const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reserve.port!; await reserve.stop(true);
  f.deps.open = async url => { expect(new URL(url).searchParams.get("port")).toBe(String(port)); await authorize(url); };
  expect((await f.run(["login", "--callback-port", String(port), "--json"])).code).toBe(0);
  const invalid = await fixture(); expect((await invalid.run(["login", "--callback-port", "65536", "--json"])).code).toBe(2); expect(invalid.calls).toHaveLength(0);
});

test("SIGINT and SIGTERM revoke the in-flight temporary token and remove signal listeners", async () => {
  const { EventEmitter } = await import("node:events");
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const signals = new EventEmitter();
    const f = await fixture({ fetch: call => {
      if (!call.url.endsWith("/_bedrock/q/clients")) return;
      return new Promise<Response>((_, reject) => {
        call.init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        queueMicrotask(() => signals.emit(signal));
      });
    } });
    f.deps.signals = signals;
    expect((await f.run(["clients", "--json"])).code).toBe(1);
    expect(revoked(f).map(call => call.url.split("/").at(-1))).toEqual(["id-1"]);
    expect(signals.listenerCount(signal)).toBe(0);
    expect((await f.run(["tokens", "prune", "--json"])).json.value.stale).toEqual([]);
  }
});
test("signal during mint waits for the id, then revokes without calling owner functions", async () => {
  const { EventEmitter } = await import("node:events"); const signals = new EventEmitter();
  const f = await fixture({ fetch: call => { if (call.url.endsWith("/service-tokens") && call.method === "POST") signals.emit("SIGTERM"); return undefined; } });
  f.deps.signals = signals;
  expect((await f.run(["clients", "--json"])).json.error.code).toBe("INTERRUPTED");
  expect(revoked(f)).toHaveLength(1); expect(f.calls.some(call => call.url.includes("/_bedrock/"))).toBe(false);
});
test("tokens prune keeps failed cleanup metadata in a private journal and requires apply to revoke", async () => {
  let failCleanup = true;
  const f = await fixture({ fetch: call => call.method === "DELETE" && failCleanup ? denied("REVOKE_FAILED") : undefined });
  expect((await f.run(["clients", "--json"])).code).toBe(1);
  const { readdir } = await import("node:fs/promises");
  const directory = join(f.home, "comms/temporary-tokens"), files = await readdir(directory);
  expect(files).toHaveLength(1);
  const file = join(directory, files[0]!); const record = JSON.parse(await readFile(file, "utf8"));
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(record)).not.toContain("brk_");
  // Model a stale token from a process that no longer exists, without touching real state.
  await writeFile(file, JSON.stringify({ ...record, createdAt: Date.now() - 7_200_000, host: "old-test-host", pid: 99999999 }));
  failCleanup = false; const deletes = revoked(f).length, mints = minted(f).length;
  expect((await f.run(["tokens", "prune", "--json"])).json.value.stale).toHaveLength(1);
  expect(revoked(f)).toHaveLength(deletes); expect(minted(f)).toHaveLength(mints);
  expect((await f.run(["tokens", "prune", "--apply", "--json"])).json.value.stale).toHaveLength(1);
  expect(revoked(f)).toHaveLength(deletes + 1); expect(await readdir(directory)).toHaveLength(0);
});
test("doctor checks every system without sending messages or writing Cloudflare configuration", async () => {
  const rule = (local: string) => ({ id: local, name: `comms client: ${local}`, enabled: true, matchers: [{ type: "literal", field: "to", value: `${local}@notify.example.test` }], actions: [{ type: "worker", value: ["comms-inbound"] }] });
  const f = await fixture({ env: { CLOUDFLARE_API_TOKEN: "private-cf", COMMS_CF_ZONE_ID: "b".repeat(32), COMMS_MAIL_DOMAIN: "notify.example.test", COMMS_MAIL_RELAY_URL: "https://comms-inbound.example.test", COMMS_CF_ACCOUNT_ID: "a".repeat(32) }, fetch: call => {
    const url = new URL(call.url);
    if (url.hostname === "api.cloudflare.com") {
      const result = url.pathname.endsWith("/rules") ? [rule("comms"), rule("chrono")]
        : url.pathname.endsWith("/addresses") ? [{ email: "owner@example.test", verified: "2026-01-01" }]
        : { support_subaddress: true };
      return Response.json({ success: true, result, result_info: { total_pages: 1 } });
    }
    if (url.pathname === "/send") return new Response(null, { status: 404 });
    if (url.pathname === "/health") return Response.json({ service: "comms", state: "ok" });
    if (call.method === "GET" && url.pathname.endsWith("/secrets")) return ok({ secrets: ["COMMS_MAIL_RELAY_URL", "COMMS_MAIL_RELAY_TOKEN", "POKE_API_KEY", "NTFY_TOPIC", ...discordNames].map(name => ({ name })) });
    if (url.pathname.endsWith("/destinations")) return ok([{ id: "me", email: "owner@example.test", emailVerifiedInCf: true, ntfy: true }]);
  } });
  const result = await f.run(["doctor", "--json"]);
  expect(result.code).toBe(0); expect(result.json.value.checks.every((check: any) => check.status === "ok" && check.hint)).toBe(true);
  expect(result.json.value.checks.map((check: any) => check.name)).toEqual(["health", "secrets.email", "secrets.poke", "secrets.ntfy", "secrets.discord", "discord.app", "discord.interactions_endpoint", "worker", "cloudflare.routes", "cloudflare.support_subaddress", "destination.me.email", "discord.links", "ntfy.destinations", "inbound.token"]);
  expect(f.calls.filter(call => new URL(call.url).hostname === "api.cloudflare.com").every(call => call.method === "GET")).toBe(true);
  expect(f.calls.some(call => call.url.includes("/_bedrock/m/"))).toBe(false);
  expect(f.output.join(" ")).not.toContain("private-cf");
});
test("doctor retains independent diagnostics when health or Cloudflare access fails", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/send") ? new Response(null, { status: 404 }) : undefined });
  const result = await f.run(["doctor", "--json"]);
  expect(result.code).toBe(1);
  expect(result.json.value.checks).toContainEqual(expect.objectContaining({ name: "cloudflare.routes", status: "unknown" }));
  expect(result.json.value.checks).toContainEqual(expect.objectContaining({ name: "inbound.token", status: "ok" }));
});
test("destination verify requires Cloudflare's exact verified address before changing the local flag", async () => {
  for (const match of [true, false]) {
    const f = await fixture({ env: { CLOUDFLARE_API_TOKEN: "private-cf", COMMS_CF_ZONE_ID: "b".repeat(32), COMMS_MAIL_DOMAIN: "notify.example.test", COMMS_MAIL_RELAY_URL: "https://comms-inbound.example.test", COMMS_CF_ACCOUNT_ID: "a".repeat(32) }, fetch: call => {
      if (new URL(call.url).hostname === "api.cloudflare.com") return Response.json({ success: true, result: [{ email: match ? "owner@example.test" : "other@example.test", verified: "2026-01-01" }], result_info: { total_pages: 1 } });
    } });
    const result = await f.run(["destination", "verify", "me", "--check-cloudflare", "--json"]);
    expect(result.code).toBe(match ? 0 : 1);
    expect(f.calls.some(call => call.url.endsWith("/markEmailVerified"))).toBe(match);
  }
});

test("uncertain linkage recovery survives a separate temporary-token cleanup failure", async () => {
  const f = await fixture({ fetch: call => {
    if (call.url.endsWith("/createInboundToken")) throw new Error("lost response");
    if (call.method === "DELETE") return denied("REVOKE_FAILED");
  } });
  const result = await f.run(["inbound-token", "--discard", "--json"]);
  expect(result.json.error).toMatchObject({ code: "LINK_OUTCOME_UNKNOWN", committed: "unknown", tokenId: "id-2", temporaryTokenId: "id-1" });
  expect(result.json.error.hint).toContain("cleanup also failed");
});


const inviteId = "01J00000000000000000000000";
const inviteResult = { invite: { id: inviteId, destinationId: "alice", channels: ["discord"], createdAt: 1, expiresAt: Date.now() + 7 * 86_400_000, revokedAt: null, used: {}, state: "active" }, url: "https://comms.example.test/join/share-this-code", destinationCreated: true };
test("destination invite validates args before minting any temporary token", async () => {
  for (const args of [[], ["--channels", "email"], ["--channels", "discord,discord"], ["--channels", "discord", "--expires", "9m"], ["--channels", "discord", "--expires", "31d"], ["--channels", "discord", "--expires", "7days"], ["--channels", "discord", "--expires", "9999999999999999999d"], ["--channels", "discord", "--label", " "], ["--channels", "discord", "--label", "a".repeat(65)]]) {
    const f = await fixture();
    expect(await f.run(["destination", "invite", "alice", ...args, "--json"])).toMatchObject({ code: 2, json: { ok: false, error: { code: "INVALID_ARGS" } } });
    expect(f.calls).toHaveLength(0);
  }
});
test("destination invite uses only the createInvite grant, passes optional values, and preserves JSON envelope", async () => {
  for (const [expiry, ms] of [["10m", 600_000], ["12h", 43_200_000], ["30d", 2_592_000_000]] as const) {
    const f = await fixture({ fetch: call => call.url.endsWith("/createInvite") ? ok(inviteResult) : undefined });
    const result = await f.run(["destination", "invite", "alice", "--channels", "discord", "--label", " Alice ", "--expires", expiry, "--json"]);
    expect(result).toEqual({ code: 0, json: { ok: true, value: inviteResult } });
    expect(minted(f)[0]!.body.permissions).toEqual(["mutation:createInvite"]);
    expect(rpc(f, "createInvite").body).toEqual({ destination: "alice", channels: ["discord"], label: "Alice", expiresInMs: ms });
    expect(revoked(f)).toHaveLength(1);
  }
});
test("destination invite human output prints the shareable URL alone, expiry and next step", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/createInvite") ? ok(inviteResult) : undefined });
  expect((await f.run(["destination", "invite", "alice", "--channels", "discord", "--label", "Alice"])).code).toBe(0);
  expect(f.output[0]).toBe(inviteResult.url);
  expect(f.output.join("\n")).toContain(new Date(inviteResult.invite.expiresAt).toISOString());
  expect(f.output.join("\n")).toContain("in 7 days");
  expect(f.output.join("\n")).toContain("Destination created: yes");
  expect(f.output.join("\n")).toContain("Send this link to Alice. They click Connect Discord; you'll see the link under destination invites alice.");
});
test("destination invite defaults expiry on the server; invites lists states with a narrow query grant", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/createInvite") ? ok(inviteResult) : call.url.endsWith("/invites") ? ok([inviteResult.invite]) : undefined });
  expect((await f.run(["destination", "invite", "alice", "--channels", "discord", "--json"])).code).toBe(0);
  expect(rpc(f, "createInvite").body).toEqual({ destination: "alice", channels: ["discord"] });
  expect((await f.run(["destination", "invites", "alice", "--json"])).json.value).toEqual([inviteResult.invite]);
  expect(minted(f)[1]!.body.permissions).toEqual(["query:invites"]);
  expect(rpc(f, "invites").body).toEqual({ destination: "alice" });
  expect((await f.run(["destination", "invites", "alice"])).code).toBe(0);
  expect(f.output.at(-1)).toContain("state: active");
});
test("invite revoke accepts an invite ULID rather than a destination slug and unlink accepts Discord only", async () => {
  const f = await fixture();
  expect((await f.run(["destination", "invite-revoke", inviteId, "--json"])).json).toEqual({ ok: true, value: { id: inviteId } });
  expect(minted(f)[0]!.body.permissions).toEqual(["mutation:revokeInvite"]);
  expect((await f.run(["destination", "unlink", "alice", "--channel", "discord", "--json"])).json).toEqual({ ok: true, value: { id: "alice", channel: "discord" } });
  expect(minted(f)[1]!.body.permissions).toEqual(["mutation:unlinkDestination"]);
  for (const args of [["invite-revoke", "bad-id"], ["invites", "Bad_Name"], ["unlink", "alice"], ["unlink", "alice", "--channel", "email"], ["invites", "alice", "--channels", "discord"]]) {
    const bad = await fixture(); expect((await bad.run(["destination", ...args, "--json"])).code).toBe(2); expect(bad.calls).toHaveLength(0);
  }
});
test("discord setup defaults to GET; only apply requests the POST grant and route, with the temporary bearer", async () => {
  for (const args of [[], ["--check"], ["--apply"]]) {
    const apply = args.includes("--apply");
    const f = await fixture({ fetch: call => call.url.endsWith("/admin/discord/setup") ? ok({ ...discordCheck, applied: true, changed: true }) : undefined });
    expect((await f.run(["discord", "setup", ...args, "--json"])).json).toMatchObject({ ok: true, value: { healthy: true } });
    expect(minted(f)[0]!.body.permissions).toEqual(apply ? DISCORD_ADMIN_PERMISSIONS : [DISCORD_ADMIN_PERMISSIONS[0]]);
    expect(rpc(f, apply ? "setup" : "discord")).toMatchObject({ method: apply ? "POST" : "GET", token: "Bearer brk_raw-1", body: undefined });
    expect(revoked(f)).toHaveLength(1);
  }
  const bad = await fixture(); expect((await bad.run(["discord", "setup", "--check", "--apply", "--json"])).code).toBe(2); expect(bad.calls).toHaveLength(0);
});
test("unhealthy Discord checks exit 1 with their successful report envelope; route failures preserve errors and clean up", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/admin/discord") ? ok({ ...discordCheck, healthy: false }) : undefined });
  expect(await f.run(["discord", "setup", "--json"])).toMatchObject({ code: 1, json: { ok: true, value: { healthy: false } } });
  const rejected = await fixture({ fetch: call => call.url.endsWith("/admin/discord/setup") ? denied("DISCORD_NOT_READY") : undefined });
  expect(await rejected.run(["discord", "setup", "--apply", "--json"])).toMatchObject({ code: 1, json: { ok: false, error: { code: "DISCORD_NOT_READY" } } });
  expect(revoked(rejected)).toHaveLength(1);
});
test("owner name trims, clears with none and validates length before token minting", async () => {
  for (const [arg, expected] of [[" Alice ", "Alice"], ["none", null]] as const) {
    const f = await fixture();
    expect((await f.run(["settings", "--owner-name", arg, "--json"])).json).toEqual({ ok: true, value: { ownerName: expected } });
    expect(rpc(f, "updateSettings").body).toEqual({ ownerName: expected });
    expect(minted(f)[0]!.body.permissions).toEqual(["query:settings", "mutation:updateSettings"]);
  }
  for (const value of [" ", "a".repeat(65)]) { const f = await fixture(); expect((await f.run(["settings", "--owner-name", value, "--json"])).code).toBe(2); expect(f.calls).toHaveLength(0); }
});
test("Discord is accepted in client register/update, settings routing and test commands", async () => {
  for (const args of [["client", "register", "new", "--display", "New", "--channels", "email,discord", "--discard"], ["client", "update", "chrono", "--channels", "discord"], ["settings", "--high", "discord", "--low", "email,discord"], ["test", "me", "discord"]]) {
    const f = await fixture(); expect((await f.run([...args, "--json"])).code).toBe(0);
    expect(f.calls.some(call => JSON.stringify(call.body).includes('"discord"'))).toBe(true);
  }
});
test("doctor reports missing Discord secret names, app warnings/failures, endpoint drift and disconnected links without writes", async () => {
  for (const status of ["warn", "fail"]) {
    const f = await fixture({ fetch: call => {
      const path = new URL(call.url).pathname;
      if (path === "/api/v1/admin/discord") return ok({ ...discordCheck, checks: [{ name: "user_install", status, hint: "Enable User Install." }], interactionsEndpoint: { current: null, expected: discordCheck.interactionsEndpoint.expected } });
      if (path.endsWith("/destinations")) return ok([{ id: "alice", links: [{ channel: "discord", status: "disconnected" }] }, { id: "bob", links: [{ channel: "discord", status: "disconnected" }] }]);
      if (path === "/send") return new Response(null, { status: 404 });
    } });
    const result = await f.run(["doctor", "--json"]);
    expect(minted(f)[0]!.body.permissions).toContain(DISCORD_ADMIN_PERMISSIONS[0]);
    expect(result.json.value.checks).toContainEqual(expect.objectContaining({ name: "secrets.discord", status: "warn", hint: expect.stringContaining("DISCORD_BOT_TOKEN") }));
    expect(result.json.value.checks).toContainEqual(expect.objectContaining({ name: "discord.app", status }));
    expect(result.json.value.checks).toContainEqual(expect.objectContaining({ name: "discord.interactions_endpoint", status: "warn", hint: expect.stringContaining("bun run admin discord setup --apply") }));
    expect(result.json.value.checks).toContainEqual(expect.objectContaining({ name: "discord.links", status: "warn", hint: expect.stringContaining("2 disconnected Discord links") }));
    const links = result.json.value.checks.find((check: any) => check.name === "discord.links");
    for (const id of ["alice", "bob"]) expect(links.hint).toContain(`bun run admin destination invite ${id} --channels discord`);
    expect(f.calls.some(call => call.url.includes("/_bedrock/m/") || call.url.endsWith("/admin/discord/setup"))).toBe(false);
  }
});
test("doctor leaves Discord diagnostics unknown when their reads fail", async () => {
  const f = await fixture({ fetch: call => call.url.endsWith("/admin/discord") || call.url.endsWith("/destinations") || call.url.endsWith("/secrets") ? denied() : call.url.endsWith("/send") ? new Response(null, { status: 404 }) : undefined });
  const result = await f.run(["doctor", "--json"]);
  for (const name of ["secrets.discord", "discord.app", "discord.interactions_endpoint", "discord.links"]) expect(result.json.value.checks).toContainEqual(expect.objectContaining({ name, status: "unknown" }));
});
test("describe keeps exact Discord route grants and documents command effects", async () => {
  const f = await fixture(); const catalog = (await f.run(["describe", "--json"])).json.value;
  const setup = catalog.commands.find((command: any) => command.command === "discord setup");
  expect(setup.grants).toEqual(DISCORD_ADMIN_PERMISSIONS);
  expect(setup.conditions).toContain("route:POST /api/v1/admin/discord/setup (only with --apply)");
  for (const command of ["destination invite", "destination invites", "destination invite-revoke", "destination unlink"]) expect(catalog.commands).toContainEqual(expect.objectContaining({ command, idempotency: expect.any(String) }));
});
