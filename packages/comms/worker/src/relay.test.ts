import { expect, test } from "bun:test";
import { timingSafeEqual } from "node:crypto";
import { relayFetch, MAX_REQUEST_BYTES, type RelayEnv } from "./relay";

// Bun lacks this Workers Web Crypto extension; use Node's native constant-time primitive in tests.
crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a as ArrayBuffer), new Uint8Array(b as ArrayBuffer));

const payload = { from: { address: "comms@notify.example.test", name: "Comms" }, to: "owner@example.test",
  subject: "Hello", text: "Hi", message_id: "01K7YYFEP30000000000000000" };
const request = (body: unknown = payload, over: RequestInit = {}, path = "/send") => new Request(`https://relay.example.test${path}`, {
  method: "POST", headers: { authorization: "Bearer test-relay-token", "content-type": "application/json" }, body: JSON.stringify(body), ...over,
});
function binding(error?: unknown) {
  const calls: { from: string; to: string; raw: string }[] = [];
  const env: RelayEnv = { COMMS_RELAY_TOKEN: "test-relay-token", EMAIL: { async send(message) {
    calls.push(message as typeof calls[number]);
    if (error !== undefined) throw error;
    return { messageId: "binding-id" };
  } } };
  const fetch = (req: Request) => relayFetch(req, env, (from, to, raw) => ({ from, to, raw }));
  return { env, calls, fetch };
}

test("authenticated POST sends the MIME once through the mocked binding", async () => {
  const { calls, fetch } = binding();
  const response = await fetch(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ from: payload.from.address, to: payload.to });
  expect(calls[0]!.raw).toContain(`Message-ID: <${payload.message_id}@notify.example.test>`);
});

test("routes, methods, missing configuration and incorrect credentials all return an empty 404", async () => {
  const { env, calls, fetch } = binding();
  for (const req of [request(payload, {}, "/"), request(payload, {}, "/send/"), request(undefined, { method: "GET", body: undefined }),
    request(payload, { headers: {} }), request(payload, { headers: { authorization: "Bearer wrong" } }),
    request(payload, { headers: { authorization: "Bearer test-relay-tokem" } }),
    request(payload, { headers: { authorization: "Bearer test-relay-token-extra" } })]) {
    const response = await fetch(req);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  }
  env.COMMS_RELAY_TOKEN = undefined;
  expect((await fetch(request())).status).toBe(404);
  expect(calls).toEqual([]);
});

test("known binding errors distinguish permanent failures from rate and daily limits", async () => {
  for (const [code, status] of Object.entries({ E_SENDER_NOT_VERIFIED: 403, E_SENDER_DOMAIN_NOT_AVAILABLE: 403,
    E_RECIPIENT_NOT_ALLOWED: 403, E_RATE_LIMIT_EXCEEDED: 429, E_DAILY_LIMIT_EXCEEDED: 429, E_TOO_MANY_ATTACHMENTS: 400 })) {
    for (const error of [Object.assign(new Error("private provider detail"), { code }), new Error(`${code}: private provider detail`)]) {
      const response = await binding(error).fetch(request());
      expect(response.status).toBe(status);
      const body = await response.json() as any;
      expect(body).toMatchObject({ ok: false, error: { code, message: expect.any(String) } });
      expect(JSON.stringify(body)).not.toContain("private provider detail");
    }
  }
});

test("unexpected binding errors return a sanitized transient failure", async () => {
  const response = await binding(new Error("token=secret body=private")).fetch(request());
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ ok: false, error: { code: "SEND_FAILED", message: "Email Routing could not send the email; try again later." } });
});

test("malformed JSON and headers fail without calling the binding", async () => {
  const { calls, fetch } = binding();
  const malformed = await fetch(request(undefined, { body: "{" }));
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toMatchObject({ ok: false, error: { code: "INVALID_JSON" } });
  const invalid = await fetch(request({ ...payload, subject: "Hello\r\nBcc: bad@example.test" }));
  expect(invalid.status).toBe(400);
  expect(calls).toEqual([]);
});

test("request and final raw limits reject oversized mail before sending", async () => {
  const { calls, fetch } = binding();
  const declared = await fetch(request(payload, { headers: { authorization: "Bearer test-relay-token", "content-length": String(MAX_REQUEST_BYTES + 1) } }));
  expect(declared.status).toBe(413);
  const streamed = await fetch(request(undefined, { body: new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(MAX_REQUEST_BYTES + 1)); controller.close();
  } }) }));
  expect(streamed.status).toBe(413);
  const encoded = await fetch(request({ ...payload, text: "x".repeat(4 * 1024 * 1024) }));
  expect(encoded.status).toBe(413);
  expect(await encoded.json()).toMatchObject({ ok: false, error: { code: "MESSAGE_TOO_LARGE" } });
  expect(calls).toEqual([]);
});
