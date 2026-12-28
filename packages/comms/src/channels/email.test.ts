import { expect, test } from "bun:test";
import { unconfiguredHint } from "./index";
import { emailChannel, emailTransport, nextUtcMidnight } from "./email";
import type { DeliveryInput, FetchFn } from "./types";

const input = (fetch: FetchFn): DeliveryInput => ({
  delivery: { id: "01DELIVERY", attempt: 1 },
  env: { COMMS_MAIL_RELAY_URL: "https://relay.example.test///", COMMS_MAIL_RELAY_TOKEN: "relay-token", COMMS_MAIL_DOMAIN: "mail.example.test" },
  fetch, target: "owner@example.test", client: { name: "chrono", displayName: "Chrono · Agenda", senderLocalPart: "calendar" },
  message: { id: "01K7YYFEP30000000000000000", subject: "Réunion", text: "À demain", html: '<img src="cid:logo">', urgency: "low", untrusted: false, replyAllowed: true },
  attachments: [{ filename: "logo.png", mime: "image/png", disposition: "inline", contentId: "logo", content: "AA==" }],
});

test("email configuration accepts either complete transport pair and prefers REST", () => {
  for (const env of [{}, { CF_ACCOUNT_ID: "a" }, { CF_EMAIL_TOKEN: "t" }, { COMMS_MAIL_RELAY_URL: "u" },
    { COMMS_MAIL_RELAY_TOKEN: "t" }, { CF_ACCOUNT_ID: "a", COMMS_MAIL_RELAY_TOKEN: "t" }]) expect(emailChannel.configured(env)).toBe(false);
  expect(emailTransport({ CF_ACCOUNT_ID: "a", CF_EMAIL_TOKEN: "t" })).toBe("rest");
  expect(emailTransport(input(async () => Response.json({ ok: true })).env)).toBe("relay");
  expect(emailChannel.configured({ COMMS_MAIL_RELAY_URL: "u", COMMS_MAIL_RELAY_TOKEN: "t" })).toBe(true);
  const hint = unconfiguredHint("email");
  for (const name of emailChannel.secrets) expect(hint).toContain(name);
  expect(hint).toContain(" or ");
});

test("relay posts sender, threading, headers and attachments and records the Message-ID", async () => {
  const signal = AbortSignal.timeout(1000);
  let seen: { url: string; init: RequestInit } | undefined;
  const base = input(async (url, init) => { seen = { url: String(url), init: init! }; return Response.json({ ok: true }); });
  const result = await emailChannel.send(base, signal);
  expect(seen!.url).toBe("https://relay.example.test/send");
  expect(seen!.init).toMatchObject({ method: "POST", signal, headers: { Authorization: "Bearer relay-token", "Content-Type": "application/json" } });
  expect(JSON.parse(String(seen!.init.body))).toEqual({
    from: { address: "calendar@mail.example.test", name: "Chrono · Agenda" }, to: "owner@example.test", subject: "Réunion", text: "À demain",
    html: '<img src="cid:logo">', reply_to: `chrono+${base.message.id}@mail.example.test`, message_id: base.message.id,
    headers: { "X-Comms-Message-Id": base.message.id, "X-Comms-Client": "chrono" },
    attachments: [{ filename: "logo.png", content: "AA==", type: "image/png", disposition: "inline", content_id: "logo" }],
  });
  expect(result.providerRef).toBe(`<${base.message.id}@mail.example.test>`);
});

test("REST credentials take precedence without changing its payload", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const base = input(async (url, init) => { seen = { url: String(url), init: init! }; return Response.json({ success: true, result: { delivered: ["owner@example.test"] } }, { headers: { "cf-ray": "rest-trace" } }); });
  const result = await emailChannel.send({ ...base, env: { ...base.env, CF_ACCOUNT_ID: "a", CF_EMAIL_TOKEN: "rest-token" } }, AbortSignal.timeout(1000));
  expect(seen!.url).toBe("https://api.cloudflare.com/client/v4/accounts/a/email/sending/send");
  expect(seen!.init.headers).toMatchObject({ Authorization: "Bearer rest-token" });
  expect(JSON.parse(String(seen!.init.body)).message_id).toBeUndefined();
  expect(result.providerRef).toBe("rest-trace");
});

test("relay omits optional fields for one-way plain text mail", async () => {
  let body: any;
  const base = input(async (_url, init) => { body = JSON.parse(String(init?.body)); return Response.json({ ok: true }); });
  await emailChannel.send({ ...base, attachments: [], message: { ...base.message, html: null, replyAllowed: false } }, AbortSignal.timeout(1000));
  for (const field of ["reply_to", "html", "attachments"]) expect(body[field]).toBeUndefined();
});

test("relay codes classify permanent, transient and daily-limit failures without leaking provider text", async () => {
  const fail = async (status: number, code?: string) => {
    const error = await emailChannel.send(input(async () => Response.json({ ok: false, error: { code, message: "private body and credentials" } }, { status })), AbortSignal.timeout(1000)).catch(error => error);
    return emailChannel.classify(error);
  };
  for (const code of ["E_RECIPIENT_NOT_ALLOWED", "E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "MESSAGE_TOO_LARGE", "E_TOO_MANY_ATTACHMENTS", "INVALID_ARGS"]) {
    const failure = await fail(403, code);
    expect(failure).toMatchObject({ kind: "permanent", code: `RELAY_${code}`, hint: expect.any(String) });
    expect(failure.message).not.toContain("private");
  }
  expect((await fail(403, "E_RECIPIENT_NOT_ALLOWED")).hint).toContain("Email Routing → Destination addresses");
  expect(await fail(429, "E_RATE_LIMIT_EXCEEDED")).toMatchObject({ kind: "retry", code: "RELAY_E_RATE_LIMIT_EXCEEDED" });
  expect(await fail(429, "E_DAILY_LIMIT_EXCEEDED")).toMatchObject({ kind: "defer", code: "RELAY_E_DAILY_LIMIT_EXCEEDED", until: nextUtcMidnight() });
  expect(await fail(502, "SEND_FAILED")).toMatchObject({ kind: "retry", code: "RELAY_SEND_FAILED" });
  expect(await fail(400)).toMatchObject({ kind: "permanent", code: "RELAY_HTTP_400" });
  expect(await fail(404)).toMatchObject({ kind: "permanent", hint: expect.stringContaining("COMMS_RELAY_TOKEN") });
  expect(await fail(400, "private\nbody")).toMatchObject({ code: "RELAY_HTTP_400" });
});

test("relay network, timeout and malformed-success responses retry", async () => {
  for (const [fetch, code] of [
    [async () => { throw new Error("connection failed"); }, "NETWORK_ERROR"],
    [async () => { throw new DOMException("timed out", "TimeoutError"); }, "TIMEOUT"],
    [async () => new Response("not JSON"), "RELAY_HTTP_200"],
    [async () => Response.json({}), "RELAY_HTTP_200"],
  ] as const) {
    const error = await emailChannel.send(input(fetch), AbortSignal.timeout(1000)).catch(error => error);
    expect(emailChannel.classify(error)).toMatchObject({ kind: "retry", code });
  }
});

test("REST requires an explicit success envelope and acknowledgement of the target", async () => {
  for (const response of [new Response("not JSON"), ...[null, {}, [], { success: true }, { success: false },
    { success: true, result: { delivered: [], queued: [] } },
    { success: true, result: { delivered: ["someone@example.test"] } },
    { success: true, result: { delivered: "owner@example.test" } },
    { success: true, result: { delivered: [null], queued: [] } }].map(value => Response.json(value))]) {
    const base = input(async () => response);
    const error = await emailChannel.send({ ...base, env: { CF_ACCOUNT_ID: "a", CF_EMAIL_TOKEN: "t" } }, AbortSignal.timeout(1000)).catch(error => error);
    expect(emailChannel.classify(error)).toMatchObject({ kind: "retry", code: "CF_PROTOCOL_ERROR" });
  }
  for (const field of ["delivered", "queued"]) {
    const base = input(async () => Response.json({ success: true, result: { [field]: ["OWNER@example.test"] } }));
    expect(await emailChannel.send({ ...base, env: { CF_ACCOUNT_ID: "a", CF_EMAIL_TOKEN: "t" } }, AbortSignal.timeout(1000))).toBeObject();
  }
});
