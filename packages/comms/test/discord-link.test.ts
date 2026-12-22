import { afterAll, beforeAll, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { startPebble } from "bedrock/server";
import { and, eq, type FunctionContext } from "bedrock";
import { createCommsPebble } from "../pebble";
import { DISCORD_API, DISCORD_AUTHORIZE } from "../src/discord-api";
import type { Env } from "../src/env";
import { hashCode, randomCode } from "../src/invites";
import { PAGE_HEADERS } from "../src/pages";
import { clients, deliveries, destinationLinks, destinations, invites, messages, oauthStates } from "../src/schema";
import { runRetention } from "../src/retention";
import { cleanup, home, owner } from "./helpers";

let runtime: Awaited<ReturnType<typeof startPebble>>;
const env: Env = { BEDROCK_CREATORS: process.env.BEDROCK_CREATORS, COMMS_PUBLIC_URL: "https://comms.example.test/",
  DISCORD_BOT_TOKEN: "bot-test", DISCORD_CLIENT_ID: "123456", DISCORD_CLIENT_SECRET: "secret-test", DISCORD_PUBLIC_KEY: "00".repeat(32) };
let externalId = "123456789012345678", tokenStatus = 200, revokeDuringExchange: string | undefined;
const calls: { url: string; headers: Headers; form?: URLSearchParams }[] = [];
const execute = async (kind: "query" | "mutation", name: string, args: unknown = null) =>
  (await runtime.execute(kind, name, args, new Request(runtime.server.url), { user: owner })).value as any;
const write = <T>(fn: (ctx: FunctionContext) => T | Promise<T>) =>
  runtime.execute.detached(new Request(runtime.server.url), ctx => ctx.write(fn), { user: owner });
const request = (path: string, init?: RequestInit) => fetch(new URL(path, runtime.server.url), { ...init, redirect: "manual" });
const makeInvite = (args: Record<string, unknown> = {}) => execute("mutation", "createInvite", { label: "Friend", ...args });
const codeOf = (invite: any) => new URL(invite.url).pathname.split("/").pop()!;
async function start(invite: any) {
  const response = await request("/discord/start", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ invite: codeOf(invite) }) });
  expect(response.status).toBe(303);
  return { response, location: new URL(response.headers.get("location")!), state: new URL(response.headers.get("location")!).searchParams.get("state")! };
}
const callback = (state: string, extra = "code=oauth-test-code") => request(`/discord/callback?state=${state}&${extra}`);
beforeAll(async () => {
  const pebble = createCommsPebble({ env: () => env, fetch: async (input, init) => {
    const url = String(input), headers = new Headers(init?.headers);
    const form = init?.body instanceof URLSearchParams ? init.body : undefined;
    calls.push({ url, headers, form });
    if (url === `${DISCORD_API}/oauth2/token`) {
      if (revokeDuringExchange) await execute("mutation", "revokeInvite", { id: revokeDuringExchange });
      return Response.json(tokenStatus === 200 ? { access_token: "access-test", refresh_token: "refresh-test", token_type: "Bearer" } : { error: "invalid_grant", detail: "sensitive-upstream-text" }, { status: tokenStatus });
    }
    if (url === `${DISCORD_API}/users/@me`) return Response.json({ id: externalId, global_name: "Friend <3", username: "friend" });
    if (url === `${DISCORD_API}/users/@me/channels`) return Response.json({ id: "dm-channel-test" });
    if (url === `${DISCORD_API}/channels/dm-channel-test/messages`) return Response.json({ id: "welcome-test" });
    throw new Error("Unexpected test provider endpoint");
  } });
  runtime = await startPebble({ dir: resolve(import.meta.dir, ".."), dataDir: join(home, "discord-link"), port: 0, pebble: { ...pebble, web: undefined } });
});
afterAll(async () => { await runtime?.stop(); cleanup(); });

test("owner invites create destinations, update labels, slug with collisions, and never expose stored hashes", async () => {
  const first = await makeInvite({ destination: "friend", label: "Friend" });
  expect(first.destinationCreated).toBe(true);
  const updated = await makeInvite({ destination: "friend", label: "Friend renamed" });
  expect(updated.destinationCreated).toBe(false);
  const row = runtime.db.select().from(destinations).where(eq(destinations.id, "friend")).get()!;
  expect(row).toMatchObject({ label: "Friend renamed", email: null, poke: false, ntfy: false });
  const a = await makeInvite({ label: "Éléonore & André" }), b = await makeInvite({ label: "Éléonore & André" });
  expect(a.invite.destinationId).toBe("eleonore-andre");
  expect(b.invite.destinationId).toBe("eleonore-andre-2");
  expect(a.url).toStartWith("https://comms.example.test/join/");
  const stored = runtime.db.select().from(invites).where(eq(invites.id, first.invite.id)).get()!;
  expect(stored.codeHash).toBe(hashCode(codeOf(first)));
  expect(first.invite).not.toHaveProperty("codeHash");
  expect(first.invite.expiresAt - first.invite.createdAt).toBe(7 * 86_400_000);
  const views = await execute("query", "invites", { destination: "friend" });
  expect(views.map((x: any) => x.id)).toEqual([updated.invite.id, first.invite.id]);
  for (const args of [{}, { label: " " }, { label: "x", expiresInMs: 1 }, { label: "x", expiresInMs: 31 * 86_400_000 }, { label: "x", channels: [] }])
    await expect(execute("mutation", "createInvite", args)).rejects.toThrow();
  await expect(runtime.execute("mutation", "createInvite", { label: "No owner" }, new Request(runtime.server.url), { user: null })).rejects.toThrow();
});
test("join has private headers, owner fallback/override, safe interpolation, and identical invalid responses", async () => {
  const invite = await makeInvite({ label: `<Friend "&">` });
  let response = await request(`/join/${codeOf(invite)}`);
  expect(response.status).toBe(200);
  for (const [key, value] of Object.entries(PAGE_HEADERS)) expect(response.headers.get(key)).toBe(value);
  expect(await response.text()).toContain("the owner invited you");
  await execute("mutation", "updateSettings", { ownerName: "  <Owner & Co>  " });
  expect((await execute("query", "settings")).ownerName).toBe("<Owner & Co>");
  response = await request(`/join/${codeOf(invite)}`);
  const html = await response.text();
  expect(html).toContain("&lt;Owner &amp; Co&gt; invited you");
  expect(html).toContain("&lt;Friend &quot;&amp;&quot;&gt;");
  const invalid = await request(`/join/${randomCode()}`), body = await invalid.text();
  expect(invalid.status).toBe(404);
  const revoked = await makeInvite(); await execute("mutation", "revokeInvite", { id: revoked.invite.id });
  const expired = await makeInvite(); await write(({ db }) => db.update(invites).set({ expiresAt: Date.now() - 1 }).where(eq(invites.id, expired.invite.id)).run());
  const used = await makeInvite(); await write(({ db }) => db.update(invites).set({ used: { discord: Date.now() } }).where(eq(invites.id, used.invite.id)).run());
  for (const code of ["malformed", codeOf(revoked), codeOf(expired), codeOf(used)]) {
    const bad = await request(`/join/${code}`); expect(bad.status).toBe(404); expect(await bad.text()).toBe(body);
  }
  await execute("mutation", "updateSettings", { ownerName: null });
  expect((await execute("query", "settings")).ownerName).toBeNull();
});
test("OAuth start binds hashed state and supplies the exact user-install consent parameters", async () => {
  const invite = await makeInvite(), { response, location, state } = await start(invite);
  expect(location.origin + location.pathname).toBe(DISCORD_AUTHORIZE);
  expect(Object.fromEntries(location.searchParams)).toEqual({ client_id: "123456", response_type: "code", redirect_uri: "https://comms.example.test/discord/callback",
    scope: "identify applications.commands", integration_type: "1", prompt: "consent", state });
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const stored = runtime.db.select().from(oauthStates).where(eq(oauthStates.stateHash, hashCode(state))).get()!;
  expect(stored).toMatchObject({ inviteId: invite.invite.id, channel: "discord", usedAt: null });
  expect(stored.expiresAt - stored.createdAt).toBe(600_000);
  expect(JSON.stringify(stored)).not.toContain(state);
  expect((await request("/discord/start", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "invite=" + "x".repeat(5000) })).status).toBe(413);
  expect((await request("/discord/start", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(400);
});
test("callback links once and enqueues a high-priority welcome atomically from the comms client", async () => {
  const invite = await makeInvite(), { state } = await start(invite);
  const response = await callback(state);
  expect(response.status).toBe(200); expect(await response.text()).toContain("You&#39;re connected ✓");
  const link = runtime.db.select().from(destinationLinks).where(eq(destinationLinks.destinationId, invite.invite.destinationId)).get()!;
  expect(link).toMatchObject({ externalId, externalName: "Friend <3", status: "active", lastError: null });
  const view = (await execute("query", "destinations")).find((x: any) => x.id === invite.invite.destinationId);
  expect(view.links).toEqual([{ channel: "discord", externalId, externalName: "Friend <3", status: "active", linkedAt: link.linkedAt, updatedAt: link.updatedAt, lastError: null }]);
  expect((await execute("query", "invites", { destination: invite.invite.destinationId }))[0]).toMatchObject({ state: "used", used: { discord: link.linkedAt } });
  const client = runtime.db.select().from(clients).where(eq(clients.name, "comms")).get()!;
  const welcome = runtime.db.select().from(messages).where(and(eq(messages.clientId, client.id), eq(messages.idempotencyKey, `welcome:${invite.invite.destinationId}:${link.linkedAt}`))).get()!;
  expect(welcome).toMatchObject({ channelsRequested: ["discord"], to: [invite.invite.destinationId], urgency: "high", subject: "Welcome to Comms" });
  expect(welcome.text).toContain("Acknowledge");
  expect(runtime.db.select().from(deliveries).where(eq(deliveries.messageId, welcome.id)).get()).toMatchObject({ channel: "discord", target: externalId });
  const tokenCall = calls.find(call => call.url.endsWith("/oauth2/token"))!;
  expect(Object.fromEntries(tokenCall.form!)).toMatchObject({ grant_type: "authorization_code", code: "oauth-test-code", redirect_uri: "https://comms.example.test/discord/callback", client_id: "123456", client_secret: "secret-test" });
  expect(calls.find(call => call.url.endsWith("/users/@me"))!.headers.get("authorization")).toBe("Bearer access-test");
  const n = calls.length; expect((await callback(state)).status).toBe(400); expect(calls.length).toBe(n);
});
test("cancellation and expired/invalid state never exchange a code; cancelled invites remain usable", async () => {
  const invite = await makeInvite(), { state } = await start(invite), n = calls.length;
  const cancelled = await callback(state, "error=access_denied");
  expect(cancelled.status).toBe(200); expect(await cancelled.text()).toContain("No problem — nothing was connected.");
  expect(calls.length).toBe(n); expect((await request(`/join/${codeOf(invite)}`)).status).toBe(200);
  expect((await callback(state)).status).toBe(400);
  const next = await start(invite);
  await write(({ db }) => db.update(oauthStates).set({ expiresAt: Date.now() - 1 }).where(eq(oauthStates.stateHash, hashCode(next.state))).run());
  expect((await callback(next.state)).status).toBe(400);
  expect((await callback(randomCode())).status).toBe(400); expect(calls.length).toBe(n);
});
test("upstream failures are sanitized and consume state; revoking during exchange prevents linking", async () => {
  const invite = await makeInvite(), { state } = await start(invite);
  tokenStatus = 400;
  try { const failed = await callback(state); expect(failed.status).toBe(502); expect(await failed.text()).not.toContain("sensitive-upstream-text"); }
  finally { tokenStatus = 200; }
  expect((await callback(state)).status).toBe(400);
  const next = await start(invite); revokeDuringExchange = invite.invite.id;
  try { expect((await callback(next.state)).status).toBe(400); } finally { revokeDuringExchange = undefined; }
  expect(runtime.db.select().from(destinationLinks).where(eq(destinationLinks.destinationId, invite.invite.destinationId)).get()).toBeUndefined();
});
test("accounts cannot be shared across destinations; relinking replaces a destination's old account", async () => {
  const shared = await makeInvite(), { state } = await start(shared);
  const conflict = await callback(state); expect(conflict.status).toBe(409); expect(await conflict.text()).toContain("already connected for someone else");
  const old = runtime.db.select().from(destinationLinks).where(eq(destinationLinks.externalId, externalId)).get()!;
  const replacement = await makeInvite({ destination: old.destinationId }); externalId = "234567890123456789";
  const next = await start(replacement); expect((await callback(next.state)).status).toBe(200);
  expect(runtime.db.select().from(destinationLinks).where(eq(destinationLinks.destinationId, old.destinationId)).get()!.externalId).toBe(externalId);
});
test("failed welcome enqueue rolls back both link and invite use while consuming the OAuth state", async () => {
  const invite = await makeInvite(), { state } = await start(invite), savedId = externalId;
  externalId = "345678901234567890";
  // Without discord in the built-in client's channels, routing the welcome fails with NO_ROUTE.
  await write(({ db }) => db.update(clients).set({ allowedChannels: ["email", "poke", "ntfy"] }).where(eq(clients.name, "comms")).run());
  try {
    expect((await callback(state)).status).toBe(500);
    expect(runtime.db.select().from(destinationLinks).where(eq(destinationLinks.destinationId, invite.invite.destinationId)).get()).toBeUndefined();
    expect(runtime.db.select().from(invites).where(eq(invites.id, invite.invite.id)).get()!.used).toEqual({});
    expect((await callback(state)).status).toBe(400);
  } finally { externalId = savedId; await write(({ db }) => db.update(clients).set({ allowedChannels: ["email", "poke", "ntfy", "discord"] }).where(eq(clients.name, "comms")).run()); }
});
test("a rate-limited welcome still links the person and only skips the welcome", async () => {
  const invite = await makeInvite(), { state } = await start(invite), savedId = externalId;
  externalId = "456789012345678901";
  await write(({ db }) => db.update(clients).set({ ratePerHour: 1 }).where(eq(clients.name, "comms")).run());
  try {
    expect((await callback(state)).status).toBe(200);
    expect(runtime.db.select().from(destinationLinks).where(eq(destinationLinks.destinationId, invite.invite.destinationId)).get()?.status).toBe("active");
    expect(runtime.db.select().from(invites).where(eq(invites.id, invite.invite.id)).get()!.used.discord).toBeNumber();
  } finally { externalId = savedId; await write(({ db }) => db.update(clients).set({ ratePerHour: 60 }).where(eq(clients.name, "comms")).run()); }
});
test("revocation, unlink and removal are idempotent and clean up open invites and links", async () => {
  const invite = await makeInvite();
  const first = await execute("mutation", "revokeInvite", { id: invite.invite.id });
  expect(await execute("mutation", "revokeInvite", { id: invite.invite.id })).toEqual(first);
  await expect(execute("mutation", "revokeInvite", { id: "unknown" })).rejects.toThrow();
  const link = runtime.db.select().from(destinationLinks).get()!;
  expect(await execute("mutation", "unlinkDestination", { id: link.destinationId, channel: "discord" })).toEqual({ id: link.destinationId, channel: "discord", removed: true });
  expect((await execute("mutation", "unlinkDestination", { id: link.destinationId, channel: "discord" })).removed).toBe(false);
  const open = await makeInvite({ destination: "to-remove" });
  await write(({ db }) => db.insert(destinationLinks).values({ destinationId: "to-remove", channel: "discord", externalId: "remove-user", status: "active", linkedAt: Date.now(), updatedAt: Date.now() }).run());
  await execute("mutation", "removeDestination", { id: "to-remove" });
  expect(runtime.db.select().from(destinationLinks).where(eq(destinationLinks.destinationId, "to-remove")).get()).toBeUndefined();
  expect(runtime.db.select().from(invites).where(eq(invites.id, open.invite.id)).get()!.revokedAt).not.toBeNull();
  expect((await request(`/join/${codeOf(open)}`)).status).toBe(404);
});
test("unconfigured Discord fails without minting a state; retention prunes only old states and invites", async () => {
  const invite = await makeInvite(), secret = env.DISCORD_BOT_TOKEN; delete env.DISCORD_BOT_TOKEN;
  try {
    const before = runtime.db.select().from(oauthStates).all().length;
    const response = await request("/discord/start", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ invite: codeOf(invite) }) }); expect(response.status).toBe(503);
    expect(runtime.db.select().from(oauthStates).all().length).toBe(before);
    expect((await request("/discord/start", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "invite=invalid" })).status).toBe(404);
  }
  finally { env.DISCORD_BOT_TOKEN = secret; }
  const { state } = await start(invite), now = Date.now();
  await write(({ db }) => db.update(oauthStates).set({ expiresAt: now - 2 * 86_400_000 }).where(eq(oauthStates.stateHash, hashCode(state))).run());
  const old = await makeInvite(); await write(({ db }) => db.update(invites).set({ revokedAt: now - 91 * 86_400_000 }).where(eq(invites.id, old.invite.id)).run());
  await write(fctx => runRetention(fctx, now));
  expect(runtime.db.select().from(oauthStates).where(eq(oauthStates.stateHash, hashCode(state))).get()).toBeUndefined();
  expect(runtime.db.select().from(invites).where(eq(invites.id, old.invite.id)).get()).toBeUndefined();
  expect(runtime.db.select().from(invites).where(eq(invites.id, invite.invite.id)).get()).toBeDefined();
});
