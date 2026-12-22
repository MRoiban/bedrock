import { afterAll, expect, test } from "bun:test";
import { cleanup, startComms } from "./helpers";

afterAll(cleanup);
const base = { to: ["me"], subject: "Fixture", text: "Fixture", channels: ["email"], idempotency_key: "fixture", wait_ms: 1000 };

test("message reads preserve reserved metadata keys and inline content_id", async () => {
  const comms = await startComms("metadata-read");
  try {
    const metadata = JSON.parse('{"__proto__":{"nested":1},"constructor":2,"prototype":3}');
    const sent = await comms.api("POST", "/api/v1/messages", "session", { ...base, metadata,
      attachments: [{ filename: "logo.png", type: "image/png", content: "AA==", disposition: "inline", content_id: "logo@example.test" }] });
    expect(sent.status).toBe(202);
    const view = await comms.api("GET", `/api/v1/messages/${sent.json.value.id}`, "session");
    expect(view.json.value.metadata).toEqual(metadata);
    expect(view.json.value.attachments[0].content_id).toBe("logo@example.test");
    expect(comms.calls[0]!.body.attachments[0].content_id).toBe("logo@example.test");
    expect((await comms.api("POST", "/api/v1/messages", "session", { ...base, metadata: [] })).status).toBe(400);
  } finally { await comms.stop(); }
});

test("raw MIME estimates enforce relay limits even for verified destinations, while REST uses its own limit", async () => {
  const attachments = [{ filename: "large.bin", content: Buffer.alloc(4 * 1024 * 1024).toString("base64") }];
  const comms = await startComms("transport-sizes", { CF_EMAIL_TOKEN: undefined,
    COMMS_MAIL_RELAY_URL: "https://relay.example.test", COMMS_MAIL_RELAY_TOKEN: "fixture" });
  try {
    await comms.execute("mutation", "markEmailVerified", { id: "me", verified: true });
    const rejected = await comms.api("POST", "/api/v1/messages", "session", { ...base, attachments });
    expect(rejected.status).toBe(413);
    expect(rejected.json.error).toMatchObject({ code: "MESSAGE_TOO_LARGE", hint: expect.any(String) });
    expect(comms.calls).toHaveLength(0);
    comms.env.CF_EMAIL_TOKEN = "fixture";
    const accepted = await comms.api("POST", "/api/v1/messages", "session", { ...base, attachments });
    expect(accepted.status).toBe(202);
    expect(accepted.json.value.status).toBe("sent");
  } finally { await comms.stop(); }
});

test("rate limit and recipient hints name the exact admin repairs", async () => {
  const comms = await startComms("validation-hints");
  try {
    const token = (await comms.execute("mutation", "registerClient", { name: "limited", displayName: "Fixture", ratePerHour: 1 })).token;
    const denied = await comms.api("POST", "/api/v1/messages", token, { ...base, to: ["guest@example.test"] });
    expect(denied.json.error.hint).toContain("bun run admin client update limited --external");
    expect(denied.json.error.hint).toContain("REST transport (Cloudflare Workers Paid)");
    await comms.api("POST", "/api/v1/messages", token, { ...base, channels: ["log"] });
    const limited = await comms.api("POST", "/api/v1/messages", token, { ...base, channels: ["log"], idempotency_key: "second" });
    expect(limited.status).toBe(429);
    expect(limited.json.error.hint).toContain("retry_after_ms");
    expect(limited.json.error.hint).toContain("bun run admin client update limited --rate-hour N");
  } finally { await comms.stop(); }
});
