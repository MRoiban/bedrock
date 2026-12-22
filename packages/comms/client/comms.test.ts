import { afterAll, beforeAll, expect, test } from "bun:test";
import { cleanup, startComms } from "../test/helpers";
import { attachment, CommsError, createComms, hashKey, idempotencyKey, type CommsClient, type CommsFetch, type InboundResult, type SendInput } from "bedrock/comms-client";

let comms: Awaited<ReturnType<typeof startComms>>;
let client: CommsClient;
let n = 0;
const input = (overrides: Partial<SendInput> = {}): SendInput => ({
  to: ["me"], subject: "Client reminder", text: "Starts at 10:00", channels: ["log"],
  idempotency_key: idempotencyKey("client-test", ++n), wait_ms: 3000, ...overrides,
});
async function errorFrom(promise: Promise<unknown>): Promise<CommsError> {
  try { await promise; } catch (error) {
    expect(error).toBeInstanceOf(CommsError);
    if (error instanceof CommsError) return error;
    throw error;
  }
  throw new Error("Expected CommsError");
}

beforeAll(async () => {
  comms = await startComms("client-helper");
  const { token } = await comms.execute("mutation", "registerClient", { name: "helper", displayName: "Helper" });
  client = createComms({ url: comms.url("/").toString(), token });
});
afterAll(async () => { await comms.stop(); cleanup(); });

test("send waits for log delivery and message reads the full response", async () => {
  const sent = await client.send(input({ metadata: { event_id: "evt_1" }, html: "<p>Starts at 10:00</p>" }));
  expect(sent.status).toBe("sent");
  expect(sent.duplicate).toBe(false);
  expect(sent.deliveries).toEqual([{ channel: "log", target: "me", status: "sent" }]);
  const message = await client.message(sent.id);
  expect(message.created_at).toBeGreaterThan(0);
  expect(message.deliveries[0]!.attempts).toBe(1);
  expect(message.deliveries[0]!.next_attempt_at).toBeGreaterThan(0);
  expect(message.deliveries[0]!.sent_at).toBeGreaterThan(0);
  expect(message).toMatchObject({ id: sent.id, client: "helper", status: "sent", text: "Starts at 10:00",
    html: "<p>Starts at 10:00</p>", metadata: { event_id: "evt_1" }, attachments: [], channels_requested: ["log"],
    untrusted: false, reply_allowed: false, body_purged_at: null,
    deliveries: [{ last_error: null, provider_ref: `log:${sent.id}` }] });
});

test("duplicate reuses the id and conflicts expose the original message id", async () => {
  const body = input();
  const first = await client.send(body);
  const duplicate = await client.send({ ...body, wait_ms: 0 });
  expect(duplicate).toMatchObject({ id: first.id, status: "sent", duplicate: true });
  const error = await errorFrom(client.send({ ...body, text: "Changed" }));
  expect(error.status).toBe(409);
  expect(error.code).toBe("IDEMPOTENCY_CONFLICT");
  expect(error.messageId).toBe(first.id);
  expect(error.extra.message_id).toBe(first.id);
  expect(error.message).toContain("different payload");
  expect(error.hint).toContain("new key");
});

test("bad credentials throw the API authentication error", async () => {
  const bad = createComms({ url: comms.url("/"), token: "brk_not_a_real_token" });
  const error = await errorFrom(bad.send(input()));
  expect(error.status).toBe(401);
  expect(["UNAUTHENTICATED", "UNKNOWN_CLIENT"]).toContain(error.code);
  expect(error.hint.length).toBeGreaterThan(0);
});

test("RATE_LIMITED preserves retryAfterMs and a duplicate does not consume quota", async () => {
  const { token } = await comms.execute("mutation", "registerClient", { name: "limited-helper", displayName: "Limited", ratePerHour: 1 });
  const limited = createComms({ url: comms.url("/"), token });
  const body = input();
  await limited.send(body);
  expect((await limited.send(body)).duplicate).toBe(true);
  const error = await errorFrom(limited.send(input()));
  // Assert numeric fields before any asymmetric matchers (Bun can mutate actuals).
  expect(error.retryAfterMs).toBeGreaterThan(3_500_000);
  expect(error.retryAfterMs).toBeLessThanOrEqual(3_600_000);
  expect(error.status).toBe(429);
  expect(error.code).toBe("RATE_LIMITED");
  expect(error.extra.retry_after_ms).toBe(error.retryAfterMs);
});

test("attachment base64 survives email delivery to the mocked Cloudflare provider", async () => {
  const file = attachment("invite.ics", "BEGIN:VCALENDAR\r\nSUMMARY:Réunion 📅\r\nEND:VCALENDAR\r\n", "text/calendar; method=REQUEST");
  const sent = await client.send(input({ channels: ["email"], attachments: [file] }));
  expect(sent.status).toBe("sent");
  const call = comms.calls.find(call => call.url.startsWith("https://api.cloudflare.com/") && call.body.headers["X-Comms-Message-Id"] === sent.id);
  expect(call).toBeDefined();
  expect(call!.body.attachments).toEqual([{ ...file, disposition: "attachment" }]);
  const message = await client.message(sent.id);
  expect(message.attachments[0]!.filename).toBe("invite.ics");
  expect(message.attachments[0]!.type).toBe(file.type!);
  expect(message.attachments[0]!.file_id.length).toBeGreaterThan(0);
});

test("messages paginates newest first with status and limit filters", async () => {
  const { token } = await comms.execute("mutation", "registerClient", { name: "paged-helper", displayName: "Paged" });
  const paged = createComms({ url: comms.url("/"), token });
  const sent = [];
  for (let i = 0; i < 3; i++) sent.push(await paged.send(input()));
  const first = await paged.messages({ limit: 2, status: "sent" });
  expect(first.messages.map(message => message.id)).toEqual([sent[2]!.id, sent[1]!.id]);
  expect(first.next_cursor).toBe(sent[1]!.id);
  expect(first.messages[0]!.created_at).toBeGreaterThan(0);
  expect("text" in first.messages[0]!).toBe(false);
  expect("attachments" in first.messages[0]!).toBe(false);
  const second = await paged.messages({ limit: 2, status: "sent", cursor: first.next_cursor! });
  expect(second.messages.map(message => message.id)).toEqual([sent[0]!.id]);
  expect(second.next_cursor).toBeNull();
  expect((await paged.messages({ status: "failed" })).messages).toEqual([]);
  expect((await paged.messages()).messages).toHaveLength(3);
});

test("destinations exposes client-safe destinations and inbound preserves the poll cursor", async () => {
  expect(await client.destinations()).toEqual({ destinations: [{ id: "me", label: "Me", channels: ["email", "poke"] }] });
  const emptyFeed = { replies: [], acks: [], next_cursor: null };
  expect(await client.inbound()).toEqual(emptyFeed);
  expect(await client.inbound({ cursor: "01J00000000000000000000000" })).toEqual({ ...emptyFeed, next_cursor: "01J00000000000000000000000" });
});

test("attachment helper encodes UTF-8, all bytes, ArrayBuffers, views and large files", () => {
  const text = "Réunion 📅";
  expect(new TextDecoder().decode(Uint8Array.from(atob(attachment("text", text).content), c => c.charCodeAt(0)))).toBe(text);
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  expect(Uint8Array.from(atob(attachment("bytes", bytes).content), c => c.charCodeAt(0))).toEqual(bytes);
  expect(attachment("buffer", bytes.buffer).content).toBe(attachment("bytes", bytes).content);
  expect(attachment("view", bytes.subarray(1, 4)).content).toBe("AQID");
  const large = new Uint8Array(100_001).fill(255);
  expect(Uint8Array.from(atob(attachment("large", large).content), c => c.charCodeAt(0))).toEqual(large);
  expect(attachment("empty", "")).toEqual({ filename: "empty", type: "application/octet-stream", content: "" });
});

test("idempotency helpers are deterministic, preserve part boundaries and enforce the limit", async () => {
  const parts = ["chrono", "reminder", "evt_1", "2026-10-20T07:45:00.000Z"];
  expect(idempotencyKey(...parts)).toBe(idempotencyKey(...parts));
  expect(idempotencyKey("chrono", "agenda", 123)).toBe("chrono:agenda:123");
  expect(idempotencyKey("a:b", "c")).not.toBe(idempotencyKey("a", "b:c"));
  expect(idempotencyKey("x".repeat(256))).toHaveLength(256);
  expect(() => idempotencyKey("x".repeat(257))).toThrow(RangeError);
  expect(() => idempotencyKey()).toThrow(RangeError);
  const hash = await hashKey("x".repeat(1000));
  expect(hash).toHaveLength(71);
  expect(hash).toBe(await hashKey("x".repeat(1000)));
  expect(await hashKey("a:b", "c")).not.toBe(await hashKey("a", "b:c"));
  expect(await hashKey("abc")).toBe("sha256:02f393ea9358560882c1fe797bf99d600aa4643a68276d8e3d714d1c4f19aecc");
});

test("fetch injection encodes paths and query values, sends bearer auth and omits cookies", async () => {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetch: CommsFetch = async (url, init) => {
    calls.push({ url: new URL(String(url)), init });
    return Response.json({ ok: true, value: { replies: [], acks: [], next_cursor: null } });
  };
  const fake = createComms({ url: "https://comms.example.test/", token: "test-token", fetch });
  await fake.inbound({ cursor: "a&cursor=b" });
  await fake.message("a/b?c");
  expect(calls[0]!.url.searchParams.get("cursor")).toBe("a&cursor=b");
  expect(calls[0]!.init!.credentials).toBe("omit");
  expect(new Headers(calls[0]!.init!.headers).get("authorization")).toBe("Bearer test-token");
  expect(calls[1]!.url.pathname).toBe("/api/v1/messages/a%2Fb%3Fc");
});

test("network failures, non-JSON and malformed envelopes have distinct typed errors", async () => {
  const fake = (fetch: CommsFetch) => createComms({ url: "https://comms.example.test", token: "test-token", fetch });
  const network = await errorFrom(fake(async () => { throw new TypeError("offline"); }).destinations());
  expect(network.code).toBe("NETWORK_ERROR");
  expect(network.status).toBe(0);
  for (const response of [
    new Response("<html>Bad gateway</html>", { status: 502 }),
    Response.json(null), Response.json({ ok: true }), Response.json({ ok: false, error: {} }),
    Response.json({ ok: true, value: {} }, { status: 503 }),
  ]) {
    const error = await errorFrom(fake(async () => response).destinations());
    expect(error.code).toBe("BAD_RESPONSE");
    expect(error.status).toBe(response.status);
    expect(error.hint.length).toBeGreaterThan(0);
  }
  const custom = await errorFrom(fake(async () => Response.json({ ok: false, error: {
    code: "FUTURE_ERROR", message: "New server error", hint: "Fix it.", detail: "preserved",
  } }, { status: 418 })).destinations());
  expect(custom.code).toBe("FUTURE_ERROR");
  expect(custom.status).toBe(418);
  expect(custom.extra).toEqual({ detail: "preserved" });
});

test("per-call timeout aborts a single send attempt without exposing the request", async () => {
  let attempts = 0;
  const fetch: CommsFetch = async (_url, init) => {
    attempts++;
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("private-body")), { once: true }));
  };
  const client = createComms({ url: "https://comms.example.test", token: "private-token", fetch, timeoutMs: 1000 });
  const error = await errorFrom(client.send(input(), { timeoutMs: 5 }));
  expect(error.code).toBe("TIMEOUT"); expect(error.status).toBe(0); expect(error.hint).toContain("same idempotency key");
  expect(attempts).toBe(1); expect(error.message).not.toContain("private");
});
test("AbortSignal cancels every helper call and pre-aborted calls never fetch", async () => {
  let attempts = 0;
  const client = createComms({ url: "https://comms.example.test", token: "private-token", fetch: async (_url, init) => {
    attempts++;
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
  } });
  for (const request of [
    (signal: AbortSignal) => client.send(input(), { signal }),
    (signal: AbortSignal) => client.message("id", { signal }),
    (signal: AbortSignal) => client.messages({}, { signal }),
    (signal: AbortSignal) => client.destinations({ signal }),
    (signal: AbortSignal) => client.inbound({}, { signal }),
  ]) {
    const abort = new AbortController(); const pending = request(abort.signal); abort.abort();
    expect((await errorFrom(pending)).code).toBe("ABORTED");
    const previous = attempts; expect((await errorFrom(request(abort.signal))).code).toBe("ABORTED"); expect(attempts).toBe(previous);
  }
});
test("client default timeout is bounded and invalid overrides fail locally", async () => {
  const client = createComms({ url: "https://comms.example.test", token: "private-token", timeoutMs: 5,
    fetch: async (_url, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true })) });
  expect((await errorFrom(client.destinations())).code).toBe("TIMEOUT");
  for (const timeoutMs of [0, -1, Infinity, 1.5]) await expect(client.destinations({ timeoutMs })).rejects.toBeInstanceOf(RangeError);
});


test("inbound unwraps replies and Discord acknowledgements with their shared cursor unchanged", async () => {
  const page: InboundResult = {
    replies: [{ id: "reply-id", message_id: "email-message", channel: "email", from: "owner@example.test", subject: "Re: Reminder", text: "Coming", received_at: 1 }],
    acks: [{ id: "ack-id", kind: "ack", channel: "discord", message_id: "discord-message", delivery_id: "delivery-id", destination: "alice", acknowledged_at: 2 }],
    next_cursor: "in1_shared",
  };
  const fake = createComms({ url: "https://comms.example.test", token: "test-token", fetch: async () => Response.json({ ok: true, value: page }) });
  const result = await fake.inbound();
  expect(result).toEqual(page);
  expect(result.acks[0]!.delivery_id).toBe("delivery-id");
  expect(result.replies[0]!.text).toBe("Coming");
});
