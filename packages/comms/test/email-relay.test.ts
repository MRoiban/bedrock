import { afterAll, expect, test } from "bun:test";
import { nextUtcMidnight } from "../src/channels/email";
import { cleanup, startComms } from "./helpers";

afterAll(cleanup);
const relayEnv = { CF_ACCOUNT_ID: undefined, CF_EMAIL_TOKEN: undefined,
  COMMS_MAIL_RELAY_URL: "https://relay.example.test", COMMS_MAIL_RELAY_TOKEN: "test-token" };

test("relay-only configuration is healthy, delivers and records the actual Message-ID", async () => {
  const comms = await startComms("relay-success", relayEnv);
  try {
    comms.providers.email = () => Response.json({ ok: true });
    expect((await (await fetch(comms.url("/health"))).json() as any).channels.email).toBe("ok");
    const { json } = await comms.api("POST", "/api/v1/messages", "session", { to: ["me"], subject: "Relay", text: "Hello", channels: ["email"], reply_allowed: true, idempotency_key: "relay", wait_ms: 3000 });
    expect(json.value.status).toBe("sent");
    expect(comms.calls).toHaveLength(1);
    expect(comms.calls[0]).toMatchObject({ url: "https://relay.example.test/send", body: { message_id: json.value.id, reply_to: `comms+${json.value.id}@notify.example.test` } });
    const view = await comms.api("GET", `/api/v1/messages/${json.value.id}`, "session");
    expect(view.json.value.deliveries[0].provider_ref).toBe(`<${json.value.id}@notify.example.test>`);
  } finally { await comms.stop(); }
});

test("external opt-in still applies; non-verified relay recipients fail permanently with a stored hint", async () => {
  const comms = await startComms("relay-recipient", relayEnv);
  try {
    const { token } = await comms.execute("mutation", "registerClient", { name: "chrono", displayName: "Chrono" });
    const body = { to: ["guest@example.test"], subject: "Invite", text: "Hello", channels: ["email"], idempotency_key: "external", wait_ms: 3000 };
    expect((await comms.api("POST", "/api/v1/messages", token, body)).json.error.code).toBe("RECIPIENT_NOT_ALLOWED");
    expect(comms.calls).toEqual([]);
    await comms.execute("mutation", "updateClient", { name: "chrono", allowExternalRecipients: true });
    comms.providers.email = () => Response.json({ ok: false, error: { code: "E_RECIPIENT_NOT_ALLOWED", message: "recipient not verified" } }, { status: 403 });
    const { json } = await comms.api("POST", "/api/v1/messages", token, body);
    expect(json.value).toMatchObject({ status: "failed", deliveries: [{ error: { code: "RELAY_E_RECIPIENT_NOT_ALLOWED", hint: expect.stringContaining("Email Routing → Destination addresses") } }] });
    const view = await comms.api("GET", `/api/v1/messages/${json.value.id}`, token);
    expect(view.json.value.deliveries[0]).toMatchObject({ attempts: 1, last_error: { hint: expect.stringContaining("REST transport") } });
    expect((await (await fetch(comms.url("/health"))).json() as any).channels.email).toBe("ok");
  } finally { await comms.stop(); }
});

test("relay daily limits defer until UTC midnight without spending an attempt", async () => {
  const comms = await startComms("relay-daily", relayEnv);
  try {
    comms.providers.email = () => Response.json({ ok: false, error: { code: "E_DAILY_LIMIT_EXCEEDED", message: "Daily limit" } }, { status: 429 });
    const { json } = await comms.api("POST", "/api/v1/messages", "session", { to: ["me"], subject: "Daily", text: "Hello", channels: ["email"], idempotency_key: "daily", wait_ms: 3000 });
    expect(json.value.deliveries[0]).toMatchObject({ status: "deferred", error: { code: "RELAY_E_DAILY_LIMIT_EXCEEDED" } });
    const view = await comms.api("GET", `/api/v1/messages/${json.value.id}`, "session");
    expect(view.json.value.deliveries[0]).toMatchObject({ attempts: 0, next_attempt_at: nextUtcMidnight() });
    expect((await (await fetch(comms.url("/health"))).json() as any).channels.email).toBe("failing");
  } finally { await comms.stop(); }
});
