import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePebble, query } from "../../config";
import { startPebble } from "..";
import { signIdentity } from "../../auth/identity";
import { matchRedirect, parseRegistration, redirectUriProblem } from "./clients";
import { CODE_TTL, MAX_CLIENTS, MAX_PENDING_CLIENTS, REFRESH_TTL, grantScope } from "./grants";

test("redirect URIs: https, loopback http with any port, private schemes; nothing a browser would run", () => {
  for (const ok of ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:33418/callback", "http://localhost/callback", "http://[::1]:9/cb", "cursor://anysphere.cursor-mcp/oauth/callback", "com.example.app:/cb"])
    expect(redirectUriProblem(ok)).toBeNull();
  for (const bad of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x", "file:///etc/passwd", "blob:https://x/y", "http://example.com/cb", "http://127.0.0.1.evil.com/cb", "https://a/b#c", "https://user:pw@a/b", "/relative", "", "x".repeat(2001)])
    expect(redirectUriProblem(bad)).not.toBeNull();
  expect(matchRedirect(["http://127.0.0.1/callback"], "http://127.0.0.1:51234/callback")).toBe(true);
  expect(matchRedirect(["http://localhost/callback"], "http://localhost:3/callback")).toBe(true);
  expect(matchRedirect(["http://127.0.0.1/callback"], "http://127.0.0.1:5/other")).toBe(false);
  expect(matchRedirect(["http://127.0.0.1/callback"], "http://localhost:5/callback")).toBe(false);
  expect(matchRedirect(["https://claude.ai/cb"], "https://claude.ai:444/cb")).toBe(false);
  expect(matchRedirect(["https://claude.ai/cb"], "https://claude.ai/cb?x=1")).toBe(false);
  expect(matchRedirect(["https://claude.ai/cb"], "https://claude.ai/cb/")).toBe(false);
  expect(matchRedirect(["http://127.0.0.1/callback"], "http://user:pw@127.0.0.1:8080/callback")).toBe(false);
  expect(matchRedirect(["http://127.0.0.1/callback"], "http://127.0.0.1:8080.evil.com/callback")).toBe(false);
  expect(matchRedirect(["http://127.0.0.1/a/callback"], "http://127.0.0.1:1/a/../a/callback")).toBe(false);
  expect(parseRegistration({ redirect_uris: ["https://a/cb"] })).toMatchObject({ authMethod: "client_secret_basic", name: "Unnamed app" });
  expect(parseRegistration({ redirect_uris: ["https://a/cb"], client_name: "Evil‮ppa\u0000 " })).toMatchObject({ name: "Evilppa" });
  expect(parseRegistration({ redirect_uris: ["https://a/cb"], grant_types: ["client_credentials"] })).toMatchObject({ error: "invalid_client_metadata" });
  expect(parseRegistration({ redirect_uris: Array(11).fill("https://a/cb") })).toMatchObject({ error: "invalid_redirect_uri" });
});

test("scopes: omitted or OIDC-only asks get every offered profile; unknown-only asks are refused, never widened", () => {
  const pebble = definePebble({ name: "scopes", queries: { a: query(() => 1), b: query(() => 2) }, tokens: { profiles: { read: ["query:a"], write: ["query:b"] }, oauth: ["read", "write"] } });
  expect(grantScope(pebble, null)).toBe("read write");
  expect(grantScope(pebble, "openid offline_access")).toBe("read write");
  expect(grantScope(pebble, "write openid")).toBe("write");
  expect(grantScope(pebble, "admin")).toMatchObject({ error: "invalid_scope" });
  expect(grantScope(definePebble({ name: "full", tokens: { oauth: true } }), "anything")).toBe("");
});

test("tokens.oauth config is validated against profiles and Bedrock's well-known paths", () => {
  const base = { name: "cfg", routes: { "POST /mcp": () => new Response() } };
  expect(() => definePebble({ ...base, tokens: { oauth: ["missing"] } })).toThrow("tokens.oauth");
  expect(() => definePebble({ ...base, tokens: { profiles: { mcp: ["route:POST /mcp"] }, oauth: [] } })).toThrow("tokens.oauth");
  expect(() => definePebble({ ...base, tokens: { profiles: { mcp: ["route:POST /mcp"] }, oauth: ["mcp", "mcp"] } })).toThrow("tokens.oauth");
  expect(() => definePebble({ ...base, tokens: { oauth: true }, routes: { "GET /.well-known/oauth-authorization-server": () => new Response() } })).toThrow("conflicts");
  expect(definePebble({ ...base, tokens: { profiles: { mcp: ["route:POST /mcp"] }, oauth: ["mcp"] } }).name).toBe("cfg");
});

const secret = "oauth-runtime-test-secret";
const alice = { id: "alice", email: "alice@example.test", name: "Alice" };
const pkce = () => {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  return { verifier, challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url") };
};

async function pebble(name: string, dir: string) {
  process.env.BEDROCK_IDENTITY_SECRET = secret;
  const runtime = await startPebble({ dir, dataDir: join(dir, name), port: 0, pebble: definePebble({
    name, access: "users", tokens: { oauth: true }, queries: { who: query(ctx => ctx.token?.permissions ?? null) },
  }) });
  const origin = runtime.server.url.origin;
  const post = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) => fetch(new URL(path, origin), { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(body) });
  const register = async (body: Record<string, unknown>) => (await fetch(new URL("/_bedrock/oauth/register", origin), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const authorize = async (clientId: string, redirect: string) => {
    const { verifier, challenge } = pkce();
    const response = await post("/_bedrock/oauth/authorize", { response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", decision: "allow" }, { origin, ...signIdentity(alice, secret) });
    return { verifier, code: new URL(response.headers.get("location")!).searchParams.get("code")! };
  };
  const exchange = (clientId: string, code: string, verifier: string, redirect: string) => post("/_bedrock/oauth/token", { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect });
  return { runtime, origin, post, register, authorize, exchange };
}

test("tokens are bound to the pebble that issued them; loopback ports, code expiry and lost access are enforced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bedrock-oauth-"));
  const a = await pebble("alpha", dir), b = await pebble("beta", dir);
  try {
    const loopback = await a.register({ client_name: "CLI", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" });
    const redirect = "http://127.0.0.1:49152/callback";
    const { verifier, code } = await a.authorize(loopback.client_id, redirect);
    const writes: string[] = [];
    const stop = a.runtime.execute.onCommit(tables => writes.push(...tables));
    const tokens = await (await a.exchange(loopback.client_id, code, verifier, redirect)).json();
    stop();
    expect(tokens.scope).toBeUndefined();
    // Live ctx.tokens.list() subscriptions rerun when a grant appears.
    expect(writes).toContain("_bedrock_tokens");
    const who = (origin: string, token: string) => fetch(new URL("/_bedrock/q/who", origin), { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "null" });
    expect(await (await who(a.origin, tokens.access_token)).json()).toEqual({ ok: true, value: ["*"] });
    // Audience: another pebble has never heard of the token, client or refresh token.
    expect((await who(b.origin, tokens.access_token)).status).toBe(401);
    expect((await (await b.post("/_bedrock/oauth/token", { grant_type: "refresh_token", client_id: loopback.client_id, refresh_token: tokens.refresh_token })).json()).error).toBe("invalid_client");

    const late = await a.authorize(loopback.client_id, redirect);
    const realNow = Date.now;
    Date.now = () => realNow() + CODE_TTL + 1;
    try { expect((await (await a.exchange(loopback.client_id, late.code, late.verifier, redirect)).json()).error).toBe("invalid_grant"); }
    finally { Date.now = realNow; }

    const stale = await a.authorize(loopback.client_id, redirect);
    const staleTokens = await (await a.exchange(loopback.client_id, stale.code, stale.verifier, redirect)).json();
    Date.now = () => realNow() + REFRESH_TTL + 1;
    try { expect((await (await a.post("/_bedrock/oauth/token", { grant_type: "refresh_token", client_id: loopback.client_id, refresh_token: staleTokens.refresh_token })).json()).error).toBe("invalid_grant"); }
    finally { Date.now = realNow; }

    a.runtime.pebble.access = { allow: [] };
    const refreshed = await a.post("/_bedrock/oauth/token", { grant_type: "refresh_token", client_id: loopback.client_id, refresh_token: tokens.refresh_token });
    expect((await refreshed.json()).error_description).toContain("no longer has access");
    a.runtime.pebble.access = "users";
    expect((await who(a.origin, tokens.access_token)).status).toBe(401);
  } finally { await a.runtime.stop(); await b.runtime.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("anonymous registration is capped and forgets apps that never signed anyone in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bedrock-oauth-"));
  const a = await pebble("gamma", dir);
  try {
    const sqlite = a.runtime.db.$client;
    const insert = sqlite.query("INSERT INTO _bedrock_oauth_clients (id, name, redirect_uris, auth_method, created_at) VALUES (?, 'x', '[]', 'none', ?)");
    const registerFrom = (address: string) => fetch(new URL("/_bedrock/oauth/register", a.origin), { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": address }, body: JSON.stringify({ redirect_uris: ["https://a/cb"] }) });
    for (let i = 0; i < MAX_PENDING_CLIENTS; i++) insert.run(`p${i}`, Date.now());
    expect((await registerFrom("203.0.113.1")).status).toBe(429);
    // Established clients don't count against pending, and stale pending ones are forgotten.
    sqlite.query("UPDATE _bedrock_oauth_clients SET created_at = 0").run();
    for (let i = 0; i < MAX_CLIENTS; i++) sqlite.query("INSERT INTO _bedrock_oauth_clients (id, name, redirect_uris, auth_method, created_at, used_at) VALUES (?, 'x', '[]', 'none', ?, ?)").run(`c${i}`, Date.now(), Date.now());
    expect((await registerFrom("203.0.113.1")).status).toBe(429);
    sqlite.query("UPDATE _bedrock_oauth_clients SET used_at = 1").run();
    const statuses = [];
    for (let i = 0; i < 21; i++) statuses.push((await registerFrom("203.0.113.2")).status);
    expect(statuses.slice(0, 20).every(status => status === 201)).toBe(true);
    expect(statuses[20]).toBe(429);
    expect((await registerFrom("203.0.113.3")).status).toBe(201);
    const oversized = await fetch(new URL("/_bedrock/oauth/register", a.origin), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://a/cb"], pad: "x".repeat(20_000) }) });
    expect(oversized.status).toBe(413);
  } finally { await a.runtime.stop(); rmSync(dir, { recursive: true, force: true }); }
});
