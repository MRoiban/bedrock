import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "bedrock";
import { ulid } from "../src/ids";
import { deliveries, destinationLinks, inbound, messages } from "../src/schema";
import { cleanup, owner, startComms } from "./helpers";

let comms: Awaited<ReturnType<typeof startComms>>, privateKey: CryptoKey, token: string, otherToken: string;
let deliveryId: string, messageId: string;
const recipient = "123456789012345678";
async function signed(body: string | object, timestamp = String(Math.floor(Date.now() / 1000))) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const signature = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(timestamp + raw));
  return { body: raw, headers: { "Content-Type": "application/json", "X-Signature-Ed25519": Buffer.from(signature).toString("hex"), "X-Signature-Timestamp": timestamp } };
}
const post = (init: RequestInit) => fetch(comms.url("/discord/interactions"), { method: "POST", ...init });
const action = (id = deliveryId, user = recipient) => ({ type: 3, data: { custom_id: `ack:${id}` }, user: { id: user } });
const write = <T>(fn: (ctx: import("bedrock").FunctionContext) => T | Promise<T>) => comms.runtime.execute.detached(new Request(comms.runtime.server.url), ctx => ctx.write(fn), { user: owner });
beforeAll(async () => {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  privateKey = keys.privateKey;
  comms = await startComms("discord-interactions", { DISCORD_PUBLIC_KEY: Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex") });
  token = (await comms.execute("mutation", "registerClient", { name: "acks", displayName: "Acks" })).token;
  otherToken = (await comms.execute("mutation", "registerClient", { name: "other-acks", displayName: "Other" })).token;
  // Fixture the provider outcome directly; this tests interactions independently of the Discord transport.
  const sent = await comms.api("POST", "/api/v1/messages", token, { to: ["me"], subject: "Read this", text: "Hello", channels: ["log"], idempotency_key: "ack-fixture" });
  messageId = sent.json.value.id;
  const row = comms.runtime.db.select().from(deliveries).where(eq(deliveries.messageId, messageId)).get()!;
  deliveryId = row.id;
  await write(({ db }) => {
    db.update(deliveries).set({ channel: "discord", target: recipient, status: "sent", leaseUntil: null }).where(eq(deliveries.id, row.id)).run();
    db.insert(destinationLinks).values({ destinationId: "me", channel: "discord", externalId: recipient, status: "active", linkedAt: Date.now(), updatedAt: Date.now() }).run();
  });
});
afterAll(async () => { await comms?.stop(); cleanup(); });

test("signed PING returns type 1; unsigned, altered, stale and malformed headers fail before parsing", async () => {
  const ping = await post(await signed({ type: 1 })); expect(ping.status).toBe(200); expect(await ping.json()).toEqual({ type: 1 });
  for (const init of [
    { body: "this is not json" },
    { body: "not-json", headers: { "X-Signature-Ed25519": "00".repeat(64), "X-Signature-Timestamp": String(Math.floor(Date.now() / 1000)) } },
    { ...await signed({ type: 1 }), body: "invalid altered json" },
    await signed({ type: 1 }, String(Math.floor(Date.now() / 1000) - 901)),
    await signed({ type: 1 }, String(Math.floor(Date.now() / 1000) + 901)),
    await signed({ type: 1 }, "not-a-timestamp"),
  ]) { const response = await post(init); expect(response.status).toBe(401); expect(await response.text()).toBe(""); }
  expect((await post(await signed("not-json"))).status).toBe(400);
  expect((await post({ body: "x".repeat(64 * 1024 + 1) })).status).toBe(413);
  const key = comms.env.DISCORD_PUBLIC_KEY;
  try {
    delete comms.env.DISCORD_PUBLIC_KEY; expect((await post(await signed({ type: 1 }))).status).toBe(401);
    comms.env.DISCORD_PUBLIC_KEY = "invalid-key"; expect((await post(await signed({ type: 1 }))).status).toBe(401);
    const alternate = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
    comms.env.DISCORD_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey("raw", alternate.publicKey)).toString("hex");
    expect((await post(await signed({ type: 1 }))).status).toBe(401);
  } finally { comms.env.DISCORD_PUBLIC_KEY = key; }
  expect((await post(await signed({ type: 1 }))).status).toBe(200);
});
test("only the recipient can acknowledge; unknown delivery, channel and custom IDs are ephemeral", async () => {
  const wrong = await post(await signed(action(deliveryId, "someone-else")));
  expect(await wrong.json()).toEqual({ type: 4, data: { flags: 64, content: "Only the recipient can acknowledge this message." } });
  expect(comms.runtime.db.select().from(deliveries).where(eq(deliveries.id, deliveryId)).get()!.acknowledgedAt).toBeNull();
  expect(comms.runtime.db.select().from(inbound).all()).toHaveLength(0);
  const missing = await post(await signed(action(ulid())));
  expect(await missing.json()).toEqual({ type: 4, data: { flags: 64, content: "This notification is no longer tracked." } });
  for (const input of [{ type: 3, data: { custom_id: "other" } }, { type: 3, data: { custom_id: "ack:bad" } }, { type: 2 }, null])
    expect(await (await post(await signed(JSON.stringify(input)))).json()).toEqual({ type: 4, data: { flags: 64, content: "Unsupported action." } });
  await write(({ db }) => db.update(deliveries).set({ channel: "email" }).where(eq(deliveries.id, deliveryId)).run());
  expect((await (await post(await signed(action()))).json() as any).data.content).toBe("This notification is no longer tracked.");
  await write(({ db }) => db.update(deliveries).set({ channel: "discord" }).where(eq(deliveries.id, deliveryId)).run());
});
test("ack sets the timestamp and one scoped feed row; replays return the same disabled button", async () => {
  const response = await post(await signed(action()));
  const expected = { type: 7, data: { components: [{ type: 1, components: [{ type: 2, style: 2, label: "Acknowledged", custom_id: `ack:${deliveryId}`, disabled: true }] }] } };
  expect(response.status).toBe(200); expect(await response.json()).toEqual(expected);
  const ackAt = comms.runtime.db.select().from(deliveries).where(eq(deliveries.id, deliveryId)).get()!.acknowledgedAt;
  expect(ackAt).toBeNumber();
  const feed = (await comms.api("GET", "/api/v1/inbound", token)).json.value;
  expect(feed.replies).toEqual([]);
  expect(feed.acks).toEqual([{ id: expect.any(String), kind: "ack", channel: "discord", message_id: messageId, delivery_id: deliveryId, destination: "me", acknowledged_at: ackAt }]);
  expect((await comms.api("GET", "/api/v1/inbound", otherToken)).json.value).toEqual({ replies: [], acks: [], next_cursor: null });
  expect((await comms.api("GET", `/api/v1/inbound?cursor=${feed.next_cursor}`, token)).json.value).toEqual({ replies: [], acks: [], next_cursor: feed.next_cursor });
  const replay = await signed({ type: 3, data: { custom_id: `ack:${deliveryId}` }, member: { user: { id: recipient } } });
  const responses = await Promise.all([post(replay), post(replay)]);
  for (const result of responses) expect(await result.json()).toEqual(expected);
  expect(comms.runtime.db.select().from(inbound).all()).toHaveLength(1);
  expect(comms.runtime.db.select().from(deliveries).where(eq(deliveries.id, deliveryId)).get()!.acknowledgedAt).toBe(ackAt);
});
test("email reply fields remain identical and acknowledgements share their sequence page and cursor", async () => {
  const sent = await comms.api("POST", "/api/v1/messages", token, { to: ["me"], subject: "Email", text: "Reply here", channels: ["email"], reply_allowed: true, idempotency_key: "email-fixture" });
  const inboundToken = (await comms.execute("mutation", "createInboundToken")).token;
  const received = await comms.api("POST", "/api/v1/inbound/email", inboundToken, { from: "OWNER@example.test", to: `acks+${sent.json.value.id}@notify.example.test`, subject: "Re: Email", text: "I've seen it", headers: {}, raw_base64: Buffer.from("Subject: Reply\r\n\r\nI've seen it").toString("base64") });
  const feed = (await comms.api("GET", "/api/v1/inbound", token)).json.value;
  expect(feed.replies).toEqual([{ id: received.json.value.id, message_id: sent.json.value.id, channel: "email", from: "OWNER@example.test", subject: "Re: Email", text: "I've seen it", received_at: expect.any(Number) }]);
  expect(feed.acks).toHaveLength(1);
  expect((await comms.api("GET", `/api/v1/inbound?cursor=${feed.next_cursor}`, token)).json.value).toEqual({ replies: [], acks: [], next_cursor: feed.next_cursor });
  const clientId = comms.runtime.db.select().from(messages).where(eq(messages.id, messageId)).get()!.clientId;
  await write(({ db }) => {
    for (let i = 0; i < 101; i++) db.insert(inbound).values({ id: ulid(), kind: i % 2 ? "reply" : "ack", channel: i % 2 ? "email" : "discord", clientId,
      messageId, deliveryId: i % 2 ? null : deliveryId, fromAddr: "me", subject: "", text: "", receivedAt: Date.now() }).run();
  });
  const page = (await comms.api("GET", `/api/v1/inbound?cursor=${feed.next_cursor}`, token)).json.value;
  expect(page.replies.length + page.acks.length).toBe(100);
  const last = (await comms.api("GET", `/api/v1/inbound?cursor=${page.next_cursor}`, token)).json.value;
  expect(last.replies.length + last.acks.length).toBe(1);
});
