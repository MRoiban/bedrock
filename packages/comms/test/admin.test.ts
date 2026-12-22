import { afterAll, beforeAll, expect, test } from "bun:test";
import { CLIENT_PERMISSIONS } from "../src/api";
import { DISCORD_ADMIN_PERMISSIONS } from "../src/permissions";
import { writeSetting } from "../src/settings";
import { clients } from "../src/schema";
import { eq } from "bedrock";
import { INBOUND_PERMISSION } from "../src/inbound";
import { cleanup, owner, startComms } from "./helpers";

let comms: Awaited<ReturnType<typeof startComms>>;
const rpc = (kind: "q" | "m", name: string, token: string, args: unknown = null) => comms.api("POST", `/_bedrock/${kind}/${name}`, token, args);
// Same trusted executor slot used by daemon service-token IPC; all data is in this test's temp directory.
async function mint(permissions: string[], user = owner, expiresAt?: number) {
  return (await comms.runtime.execute("mutation", "service-token", null, new Request("http://localhost"), { user }, ctx =>
    ctx.tokens.create({ name: "test service token", permissions, ...(expiresAt ? { expiresAt } : {}) }))).value;
}
async function revoke(id: string) {
  await comms.runtime.execute("mutation", "service-token", null, new Request("http://localhost"), { user: owner }, ctx => ctx.tokens.revoke(id));
}
const admin = async (fn: string) => (await mint([`mutation:${fn}`])).token;
beforeAll(async () => { comms = await startComms("admin"); });
afterAll(async () => { await comms.stop(); cleanup(); });

test("creator bearer can call precisely granted owner queries and mutations without Origin", async () => {
  const token = (await mint(["query:overview", "query:settings", "mutation:updateSettings"])).token;
  expect((await rpc("q", "overview", token)).json.value.health.service).toBe("comms");
  expect((await rpc("q", "settings", token)).json.value.inboundTokenConfigured).toBe(false);
  expect((await rpc("m", "updateSettings", token, { retention: { bodyDays: 30, rowDays: 90 } })).json.value.retention.bodyDays).toBe(30);
  expect((await rpc("q", "clients", token)).json.error.code).toBe("FORBIDDEN");
  expect((await rpc("m", "revokeClient", token, { name: "comms" })).json.error.code).toBe("FORBIDDEN");
});

test("route-only client token cannot call any owner function", async () => {
  const client = await comms.execute("mutation", "registerClient", { name: "route-only", displayName: "Route only" });
  for (const kind of ["q", "m"] as const) {
    // List every public function, including ones the CLI reaches through query/mutation.
    const names = kind === "q" ? ["overview", "messages", "message", "clients", "destinations", "settings"] : ["registerClient", "rotateClientToken", "revokeClient", "createInboundToken", "updateClient", "upsertDestination", "removeDestination", "markEmailVerified", "retryDelivery", "cancelDelivery", "sendTest", "updateSettings"];
    for (const name of names) expect((await rpc(kind, name, client.token, {})).json.error.code).toBe("FORBIDDEN");
  }
});

test("non-creator bearer is denied even with an owner grant", async () => {
  const other = await mint(["query:clients"], { id: "outsider", email: "outsider@example.test", name: "Outsider" });
  expect((await rpc("q", "clients", other.token)).json.error.code).toBe("FORBIDDEN");
});

test("bearer minting mutations require tokenId with a CLI fix-it hint", async () => {
  for (const [fn, args] of [["registerClient", { name: "missing-id", displayName: "Missing" }], ["rotateClientToken", { name: "route-only" }], ["createInboundToken", null]] as const) {
    const result = await rpc("m", fn, await admin(fn), args);
    expect(result.json.error).toMatchObject({ code: "TOKEN_ID_REQUIRED", hint: expect.stringContaining("bun run admin") });
  }
});

test("pre-minted token registration returns metadata without raw credentials and works on client routes", async () => {
  const fresh = await mint(CLIENT_PERMISSIONS);
  const result = await rpc("m", "registerClient", await admin("registerClient"), { name: "linked", displayName: "Linked", tokenId: fresh.id });
  expect(result.json.value).toMatchObject({ client: { name: "linked", hasToken: true }, token: null });
  expect((await comms.api("GET", "/api/v1/destinations", fresh.token)).json.ok).toBe(true);
});

test("tokenId rejects unknown, revoked, expired, and other-owner tokens", async () => {
  const revoked = await mint(CLIENT_PERMISSIONS); await revoke(revoked.id);
  const expired = await mint(CLIENT_PERMISSIONS, owner, Date.now() + 20);
  await Bun.sleep(30);
  const other = await mint(CLIENT_PERMISSIONS, { id: "other-owner", email: owner.email, name: "Other" });
  for (const id of ["unknown", revoked.id, expired.id, other.id]) {
    const result = await rpc("m", "registerClient", await admin("registerClient"), { name: "invalid-id", displayName: "Invalid", tokenId: id });
    expect(result.json.error).toMatchObject({ code: "INVALID_TOKEN_ID", hint: expect.any(String) });
  }
});

test("tokenId requires exact client or inbound permissions, including refusing wildcard and extra grants", async () => {
  for (const permissions of [["*"], CLIENT_PERMISSIONS.slice(1), [...CLIENT_PERMISSIONS, "query:clients"], [INBOUND_PERMISSION]]) {
    const fresh = await mint(permissions);
    expect((await rpc("m", "registerClient", await admin("registerClient"), { name: "wrong-grants", displayName: "Wrong", tokenId: fresh.id })).json.error.code).toBe("INVALID_TOKEN_PERMISSIONS");
  }
  const wrong = await mint(CLIENT_PERMISSIONS);
  expect((await rpc("m", "createInboundToken", await admin("createInboundToken"), { tokenId: wrong.id })).json.error.code).toBe("INVALID_TOKEN_PERMISSIONS");
});

test("already linked token cannot be linked to another client or reused in rotation", async () => {
  const fresh = await mint([...CLIENT_PERMISSIONS].reverse());
  const token = await admin("registerClient");
  expect((await rpc("m", "registerClient", token, { name: "first-link", displayName: "First", tokenId: fresh.id })).json.ok).toBe(true);
  expect((await rpc("m", "registerClient", token, { name: "second-link", displayName: "Second", tokenId: fresh.id })).json.error.code).toBe("TOKEN_ALREADY_LINKED");
  expect((await rpc("m", "rotateClientToken", await admin("rotateClientToken"), { name: "first-link", tokenId: fresh.id })).json.error.code).toBe("TOKEN_ALREADY_LINKED");
  expect((await comms.api("GET", "/api/v1/destinations", fresh.token)).json.ok).toBe(true);
});

test("bearer rotation revokes the predecessor in the transaction; failed rotation leaves it usable", async () => {
  const before = await comms.execute("mutation", "registerClient", { name: "rotate-linked", displayName: "Rotate" });
  const token = await admin("rotateClientToken");
  expect((await rpc("m", "rotateClientToken", token, { name: "rotate-linked", tokenId: "missing" })).json.ok).toBe(false);
  expect((await comms.api("GET", "/api/v1/destinations", before.token)).status).toBe(200);
  const fresh = await mint(CLIENT_PERMISSIONS);
  expect((await rpc("m", "rotateClientToken", token, { name: "rotate-linked", tokenId: fresh.id })).json.value).toEqual({ token: null });
  expect((await comms.api("GET", "/api/v1/destinations", before.token)).status).toBe(401);
  expect((await comms.api("GET", "/api/v1/destinations", fresh.token)).status).toBe(200);
  await rpc("m", "revokeClient", await admin("revokeClient"), { name: "rotate-linked" });
  expect((await comms.api("GET", "/api/v1/destinations", fresh.token)).status).toBe(401);
});

test("inbound token can be linked and rotated by a bearer; previous token is revoked", async () => {
  const token = await admin("createInboundToken"), first = await mint([INBOUND_PERMISSION]);
  expect((await rpc("m", "createInboundToken", token, { tokenId: first.id })).json.value).toEqual({ token: null });
  expect((await rpc("m", "createInboundToken", token, { tokenId: first.id })).json.error.code).toBe("TOKEN_ALREADY_LINKED");
  const second = await mint([INBOUND_PERMISSION]);
  expect((await rpc("m", "createInboundToken", token, { tokenId: second.id })).json.ok).toBe(true);
  expect((await comms.api("POST", "/api/v1/inbound/email", first.token, {})).status).toBe(401);
  const settings = await rpc("q", "settings", (await mint(["query:settings"])).token);
  expect(settings.json.value.inboundTokenConfigured).toBe(true);
});

test("bearer can update clients/destinations, verify email and enqueue a provider-mocked test", async () => {
  const token = (await mint(["mutation:updateClient", "mutation:upsertDestination", "mutation:markEmailVerified", "mutation:sendTest", "query:destinations"])).token;
  expect((await rpc("m", "updateClient", token, { name: "linked", displayName: "Updated" })).json.value.displayName).toBe("Updated");
  expect((await rpc("m", "upsertDestination", token, { id: "agent", label: "Agent", email: "agent@example.test" })).json.ok).toBe(true);
  expect((await rpc("m", "markEmailVerified", token, { id: "agent" })).json.value.emailVerifiedInCf).toBe(true);
  expect((await rpc("q", "destinations", token)).json.value.some((row: { id: string }) => row.id === "agent")).toBe(true);
  expect((await rpc("m", "sendTest", token, { destination: "agent", channel: "email" })).json.ok).toBe(true);
});

test("session minting still returns raw tokens once without needing tokenId", async () => {
  const registered = await rpc("m", "registerClient", "session", { name: "session-admin", displayName: "Session" });
  expect(registered.json.value.token).toStartWith("brk_");
  const rotated = await rpc("m", "rotateClientToken", "session", { name: "session-admin" });
  expect(rotated.json.value.token).toStartWith("brk_");
  expect((await comms.api("GET", "/api/v1/destinations", registered.json.value.token)).status).toBe(401);
  expect((await rpc("m", "createInboundToken", "session")).json.value.token).toStartWith("brk_");
  expect((await rpc("q", "overview", "session")).json.ok).toBe(true);
});


test("Discord admin routes enforce exact grants and reject client/inbound tokens even if granted", async () => {
  const secret = comms.env.DISCORD_CLIENT_SECRET;
  comms.env.DISCORD_CLIENT_SECRET = ""; // Name-only check avoids every provider call.
  try {
    const checkOnly = await mint([DISCORD_ADMIN_PERMISSIONS[0]!]);
    expect(await comms.api("GET", "/api/v1/admin/discord", checkOnly.token)).toMatchObject({ status: 200, json: { ok: true, value: { configured: false, healthy: false, missingSecrets: ["DISCORD_CLIENT_SECRET"] } } });
    expect((await comms.api("POST", "/api/v1/admin/discord/setup", checkOnly.token)).status).toBe(403);
    const admin = await mint(DISCORD_ADMIN_PERMISSIONS);
    expect(await comms.api("POST", "/api/v1/admin/discord/setup", admin.token)).toMatchObject({ status: 409, json: { ok: false, error: { code: "DISCORD_NOT_READY" } } });
    const linked = await mint(DISCORD_ADMIN_PERMISSIONS);
    // Simulate an accidentally over-granted linked client credential: handler must still deny it.
    await comms.runtime.execute("mutation", "test-link", null, new Request("http://localhost"), { user: owner }, ctx =>
      ctx.db.update(clients).set({ tokenId: linked.id }).where(eq(clients.name, "route-only")).run());
    const inbound = await mint([...DISCORD_ADMIN_PERMISSIONS, INBOUND_PERMISSION]);
    await comms.runtime.execute("mutation", "test-inbound-link", null, new Request("http://localhost"), { user: owner }, ctx => {
      writeSetting(ctx.db, "inboundTokenId", inbound.id);
    });
    for (const token of [linked.token, inbound.token]) {
      for (const [method, path] of [["GET", "/api/v1/admin/discord"], ["POST", "/api/v1/admin/discord/setup"]]) {
        expect(await comms.api(method!, path!, token)).toMatchObject({ status: 403, json: { ok: false, error: { code: "FORBIDDEN", hint: "Use bun run admin discord setup with the owner's admin login." } } });
      }
    }
    expect((await comms.api("GET", "/api/v1/admin/discord", "session")).status).toBe(200);
    expect((await comms.api("GET", "/api/v1/admin/discord", null)).status).toBe(401);
  } finally { comms.env.DISCORD_CLIENT_SECRET = secret; }
});
