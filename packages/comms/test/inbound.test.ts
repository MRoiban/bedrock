import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "bedrock";
import { isUlid } from "../src/ids";
import { INBOUND_PERMISSION, MAX_RAW_BYTES } from "../src/inbound";
import { runRetention } from "../src/retention";
import { inbound } from "../src/schema";
import { inboundRaw } from "../src/storage";
import { cleanup, owner, startComms } from "./helpers";

let comms: Awaited<ReturnType<typeof startComms>>;
let token: string, otherToken: string, inboundToken: string, messageId: string;
const raw = "From: owner@example.test\r\nSubject: Re: Lecture\r\n\r\nI'll be there.\r\n";
const reply = (over: Record<string, unknown> = {}) => ({ from: "OWNER@example.test", to: `chrono+${messageId}@notify.example.test`,
  subject: "Re: Lecture", text: "I'll be there.", headers: { "message-id": "<reply@example.test>", "in-reply-to": null, references: null },
  raw_base64: Buffer.from(raw).toString("base64"), ...over });
const post = (body = reply(), auth = inboundToken) => comms.api("POST", "/api/v1/inbound/email", auth, body);
const feed = (auth = token, cursor = "") => comms.api("GET", `/api/v1/inbound${cursor ? `?cursor=${cursor}` : ""}`, auth);

beforeAll(async () => {
  comms = await startComms("inbound");
  token = (await comms.execute("mutation", "registerClient", { name: "chrono", displayName: "Chrono", senderLocalPart: "calendar" })).token;
  otherToken = (await comms.execute("mutation", "registerClient", { name: "other", displayName: "Other" })).token;
  inboundToken = (await comms.execute("mutation", "createInboundToken")).token;
  const sent = await comms.api("POST", "/api/v1/messages", token, { to: ["me"], subject: "Lecture", text: "Starts 10:00",
    channels: ["email"], reply_allowed: true, idempotency_key: "reply", wait_ms: 3000 });
  expect(sent.json.value.status).toBe("sent");
  messageId = sent.json.value.id;
});
afterAll(async () => { await comms?.stop(); cleanup(); });

test("reply-enabled email round trip is stored with raw MIME, scoped and cursor-pollable", async () => {
  expect(comms.calls.find(call => call.body.subject === "Lecture")!.body.reply_to).toBe(`chrono+${messageId}@notify.example.test`);
  const received = await post();
  expect(received.status).toBe(200);
  expect(received.json.value).toEqual({ accepted: true, id: expect.any(String) });
  expect(isUlid(received.json.value.id)).toBe(true);
  const first = (await feed()).json.value;
  expect(first).toEqual({ replies: [{ id: received.json.value.id, message_id: messageId, channel: "email", from: "OWNER@example.test",
    subject: "Re: Lecture", text: "I'll be there.", received_at: expect.any(Number) }], acks: [], next_cursor: expect.stringMatching(/^in1_/) });
  expect((await feed(token, first.next_cursor)).json.value).toEqual({ replies: [], acks: [], next_cursor: first.next_cursor });
  expect((await feed(otherToken)).json.value).toEqual({ replies: [], acks: [], next_cursor: null });
  const row = comms.runtime.db.select().from(inbound).where(eq(inbound.id, received.json.value.id)).get()!;
  const blob = await comms.runtime.execute.detached(new Request("http://localhost"), ctx =>
    ctx.read(({ storage }) => storage.get(inboundRaw, row.rawFileId!)), { user: null });
  expect(await blob.text()).toBe(raw);
  // A route-only token cannot download raw mail, enumerate the feed, or send mail.
  expect((await comms.api("GET", `/_bedrock/files/inbound-raw/${row.rawFileId}`, token)).status).toBe(403);
  expect((await feed(inboundToken)).status).toBe(403);
  expect((await comms.api("POST", "/api/v1/messages", inboundToken, {})).status).toBe(403);
});

test("unknown senders and unmatched replies are silently dropped without files or rows", async () => {
  const before = comms.runtime.db.select().from(inbound).all().length;
  for (const body of [reply({ from: "stranger@example.test" }), reply({ to: "nobody@notify.example.test" }),
    reply({ to: `chrono+${messageId}@wrong.example.test` }), reply({ to: `other+${messageId}@notify.example.test`,
      headers: { "in-reply-to": `<${messageId}>` } })]) {
    expect((await post(body)).json).toEqual({ ok: true, value: { accepted: false } });
  }
  expect(comms.runtime.db.select().from(inbound).all()).toHaveLength(before);
  expect((await feed(otherToken)).json.value.replies).toEqual([]);
  const files = await comms.runtime.execute.detached(new Request("http://localhost"), ctx =>
    ctx.read(({ storage }) => storage.list(inboundRaw, { limit: 100 })), { user: null });
  expect(files).toHaveLength(before);
});

test("only the current dedicated inbound token can ingest, and only the owner can mint it", async () => {
  for (const auth of [token, "session"]) {
    const result = await post(reply(), auth);
    expect(result.status).toBe(403);
    expect(result.json).toMatchObject({ ok: false, error: { code: "FORBIDDEN", hint: expect.any(String) } });
  }
  expect((await comms.api("POST", "/_bedrock/m/createInboundToken", token, null)).status).toBe(403);
  const unrelated = await comms.runtime.execute.detached(new Request("http://localhost"), ctx =>
    ctx.write(({ tokens }) => tokens.create({ name: "unrelated route token", permissions: [INBOUND_PERMISSION] })), { user: owner });
  expect((await post(reply(), unrelated.token)).status).toBe(403);
  const previous = inboundToken;
  inboundToken = (await comms.execute("mutation", "createInboundToken")).token;
  expect(inboundToken).toStartWith("brk_");
  expect((await post(reply(), previous)).status).toBe(401);
  expect((await post()).json.value.accepted).toBe(true);
});

test("fallback matches comms IDs in In-Reply-To or References at the client's sender address", async () => {
  for (const headers of [{ "in-reply-to": `<${messageId}>` },
    { "in-reply-to": `<${messageId.toLowerCase()}@NOTIFY.EXAMPLE.TEST>` },
    { references: `<unrelated@example.test> <${messageId}@notify.example.test>` },
    { "in-reply-to": "<cloudflare-id@example.test>", references: `<unrelated@example.test> <${messageId}>` }]) {
    const received = await post(reply({ to: "calendar@notify.example.test", headers }));
    expect(received.json.value.accepted).toBe(true);
    expect((await feed()).json.value.replies.at(-1).message_id).toBe(messageId);
  }
  expect((await post(reply({ to: "other@notify.example.test", headers: { "in-reply-to": `<${messageId}>` } }))).json.value.accepted).toBe(false);
  expect((await post(reply({ to: "calendar@notify.example.test", headers: { "in-reply-to": `<${messageId}@wrong.example.test>` } }))).json.value.accepted).toBe(false);
});

test("relay header threading uses the configured domain and cannot override a wrong plus-address", async () => {
  comms.env.COMMS_MAIL_DOMAIN = "mail.example.test";
  try {
    const headers = { "in-reply-to": `<${messageId}@MAIL.example.test>` };
    expect((await post(reply({ to: "calendar@mail.example.test", headers }))).json.value.accepted).toBe(true);
    expect((await post(reply({ to: `other+${messageId}@mail.example.test`, headers }))).json.value.accepted).toBe(false);
    expect((await post(reply({ to: "calendar@mail.example.test", headers: { "in-reply-to": `<${messageId}@notify.example.test>` } }))).json.value.accepted).toBe(false);
  } finally { delete comms.env.COMMS_MAIL_DOMAIN; }
});

test("messages that did not allow replies cannot receive them", async () => {
  const sent = await comms.api("POST", "/api/v1/messages", token, { to: ["me"], subject: "One way", text: "No replies",
    channels: ["email"], idempotency_key: "no-reply", wait_ms: 3000 });
  expect(comms.calls.find(call => call.body.subject === "One way")!.body.reply_to).toBeUndefined();
  expect((await post(reply({ to: `chrono+${sent.json.value.id}@notify.example.test` }))).json.value.accepted).toBe(false);
});

test("inbound validation rejects malformed payloads and raw email over 5 MiB", async () => {
  for (const body of [reply({ from: "bad address" }), reply({ raw_base64: "not base64" }), reply({ typo: true })]) {
    const result = await post(body);
    expect(result.status).toBe(400);
    expect(result.json.error).toMatchObject({ code: "INVALID_ARGS", hint: expect.any(String) });
  }
  // This size still fits the base64 length bound; decoding enforces the precise limit.
  const result = await post(reply({ raw_base64: Buffer.alloc(MAX_RAW_BYTES + 1).toString("base64") }));
  expect(result.status).toBe(413);
  expect(result.json.error.code).toBe("MESSAGE_TOO_LARGE");
});

test("exactly 5 MiB of raw mail plus decoded text fits the enlarged request ceiling", async () => {
  const rawBytes = Buffer.alloc(MAX_RAW_BYTES, "x");
  const received = await post(reply({ raw_base64: rawBytes.toString("base64"), text: "x".repeat(2 * 1024 * 1024) }));
  expect(received.status).toBe(200);
  expect(received.json.value.accepted).toBe(true);
  const row = comms.runtime.db.select().from(inbound).where(eq(inbound.id, received.json.value.id)).get()!;
  const blob = await comms.runtime.execute.detached(new Request("http://localhost"), ctx =>
    ctx.read(({ storage }) => storage.get(inboundRaw, row.rawFileId!)), { user: null });
  expect(blob.size).toBe(MAX_RAW_BYTES);
});

test("retention purges reply bodies and raw files, then deletes expired rows", async () => {
  const rows = comms.runtime.db.select().from(inbound).all();
  const now = Date.now(), day = 86_400_000;
  const purged = rows[0]!, deleted = rows[1]!;
  comms.runtime.db.update(inbound).set({ receivedAt: now - 100 * day }).where(eq(inbound.id, purged.id)).run();
  comms.runtime.db.update(inbound).set({ receivedAt: now - 400 * day }).where(eq(inbound.id, deleted.id)).run();
  await comms.runtime.execute.detached(new Request("http://localhost"), ctx => ctx.write(fctx => runRetention(fctx, now)), { user: null });
  expect(comms.runtime.db.select().from(inbound).where(eq(inbound.id, purged.id)).get()).toMatchObject({ text: "", subject: "", rawFileId: null });
  expect(comms.runtime.db.select().from(inbound).where(eq(inbound.id, deleted.id)).get()).toBeUndefined();
  for (const row of [purged, deleted]) {
    await expect(comms.runtime.execute.detached(new Request("http://localhost"), ctx =>
      ctx.read(({ storage }) => storage.get(inboundRaw, row.rawFileId!)), { user: null })).rejects.toThrow();
  }
  const retained = comms.runtime.db.select().from(inbound).all().find(row => row.id !== purged.id)!;
  expect(retained.rawFileId).toBeTruthy();
});
