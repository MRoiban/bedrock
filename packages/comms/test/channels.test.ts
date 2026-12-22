import { afterAll, expect, test } from "bun:test";
import { cleanup, startComms } from "./helpers";

afterAll(cleanup);

test("missing secrets disable the channel instead of crashing", async () => {
  const comms = await startComms("unconfigured", { CF_ACCOUNT_ID: undefined, CF_EMAIL_TOKEN: undefined, POKE_API_KEY: undefined, NTFY_TOPIC: undefined,
    DISCORD_BOT_TOKEN: undefined, DISCORD_CLIENT_ID: undefined, DISCORD_CLIENT_SECRET: undefined, DISCORD_PUBLIC_KEY: undefined });
  try {
    const health = await (await fetch(comms.url("/health"))).json();
    expect(health).toEqual({ service: "comms", state: "degraded", channels: { email: "unconfigured", poke: "unconfigured", ntfy: "unconfigured", discord: "unconfigured", log: "ok" } });
    const sent = await comms.api("POST", "/api/v1/messages", "session", { to: ["me"], subject: "s", text: "t", idempotency_key: "k", channels: ["email"] });
    expect(sent.json.value).toMatchObject({ status: "failed", deliveries: [{ channel: "email", status: "failed",
      error: { code: "CHANNEL_UNCONFIGURED", hint: expect.stringContaining("CF_EMAIL_TOKEN") } }] });
    expect(comms.calls).toEqual([]);
  } finally { await comms.stop(); }
});

test("bedrock dev without secrets prints through the log channel", async () => {
  const comms = await startComms("dev", { BEDROCK_DEV: "1", CF_ACCOUNT_ID: undefined, CF_EMAIL_TOKEN: undefined, POKE_API_KEY: undefined });
  try {
    const sent = await comms.api("POST", "/api/v1/messages", "session", { to: ["me"], subject: "s", text: "t", idempotency_key: "k", channels: ["poke", "email"], wait_ms: 3000 });
    expect(sent.json.value).toMatchObject({ status: "sent", deliveries: [
      { channel: "log", target: "poke:poke", status: "sent" }, { channel: "log", target: "email:owner@example.test", status: "sent" }] });
  } finally { await comms.stop(); }
});

test("quiet hours hold normal push deliveries; high urgency and email go through", async () => {
  const comms = await startComms("quiet", {}, { quietHours: true });
  try {
    // A UTC window from an hour ago to an hour from now always contains "now".
    const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    await comms.execute("mutation", "updateSettings", { quiet: { enabled: true, start: hhmm(Date.now() - 3_600_000), end: hhmm(Date.now() + 3_600_000), tz: "UTC" } });
    const body = { to: ["me"], subject: "s", text: "t", channels: ["poke", "email"], wait_ms: 3000 };
    const normal = await comms.api("POST", "/api/v1/messages", "session", { ...body, idempotency_key: "normal" });
    expect(normal.json.value.deliveries).toEqual([{ channel: "poke", target: "poke", status: "deferred" }, { channel: "email", target: "owner@example.test", status: "sent" }]);
    const high = await comms.api("POST", "/api/v1/messages", "session", { ...body, idempotency_key: "high", urgency: "high" });
    expect(high.json.value.deliveries.map((d: { status: string }) => d.status)).toEqual(["sent", "sent"]);
    // A retry landing inside the window is held by the dispatcher too.
    const pending = comms.runtime.db.$client.query("SELECT id, next_attempt_at FROM deliveries WHERE status = 'deferred'").get() as { id: string; next_attempt_at: number };
    expect(pending.next_attempt_at).toBeGreaterThan(Date.now() + 3_000_000);
    await comms.execute("mutation", "retryDelivery", { id: pending.id });
    await Bun.sleep(300);
    expect(comms.runtime.db.$client.query("SELECT status, attempts, next_attempt_at FROM deliveries WHERE id = ?").get(pending.id)).toMatchObject({ status: "deferred", attempts: 0 });
    expect(comms.calls.filter(c => c.url.startsWith("https://poke.com/")).length).toBe(1);
  } finally { await comms.stop(); }
});
