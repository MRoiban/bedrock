import { afterAll, expect, test } from "bun:test";
import { eq } from "bedrock";
import { channelHealth } from "../src/health";
import { deliveries, messages } from "../src/schema";
import { cleanup, eventually, startComms } from "./helpers";

afterAll(cleanup);
const base = { to: ["me"], subject: "Fixture", text: "Fixture", channels: ["email"], idempotency_key: "fixture", wait_ms: 100 };

test("recipient and config failures do not mask an earlier provider outage; success recovers health", async () => {
  const comms = await startComms("health-outcomes");
  try {
    comms.providers.email = () => new Response("private provider text", { status: 502 });
    const sent = await comms.api("POST", "/api/v1/messages", "session", base);
    await eventually(() => comms.runtime.db.select().from(deliveries).get()?.lastError);
    const failed = comms.runtime.db.select().from(deliveries).get()!;
    const at = Date.now();
    comms.runtime.db.update(deliveries).set({ updatedAt: at, lastError: { code: "CF_HTTP_502", message: "Fixture", at } }).where(eq(deliveries.id, failed.id)).run();
    expect(channelHealth(comms.runtime.db, comms.env).email).toBe("failing");
    for (const [i, code] of ["RELAY_E_RECIPIENT_NOT_ALLOWED", "PERMANENT_BOUNCE", "CHANNEL_UNCONFIGURED", "RELAY_E_SENDER_NOT_VERIFIED", "CF_10001"].entries()) {
      comms.runtime.db.insert(deliveries).values({ ...failed, id: `recipient-${i}`, status: "failed", updatedAt: at + 1 + i,
        lastError: { code, message: "Fixture", at: at + 1 + i } }).run();
      expect(channelHealth(comms.runtime.db, comms.env).email).toBe("failing");
    }
    comms.runtime.db.insert(deliveries).values({ ...failed, id: "success", status: "sent", updatedAt: at + 20, sentAt: at + 20, lastError: null }).run();
    expect(channelHealth(comms.runtime.db, comms.env).email).toBe("ok");
    expect(sent.status).toBe(202);
  } finally { await comms.stop(); }
});

test("revocation suppresses queued, deferred and claimed deliveries atomically and manual retry cannot bypass it", async () => {
  const comms = await startComms("revocation-safety");
  try {
    const token = (await comms.execute("mutation", "registerClient", { name: "revoked", displayName: "Fixture" })).token;
    comms.providers.email = () => new Response("unavailable", { status: 503 });
    const sent = await comms.api("POST", "/api/v1/messages", token, base);
    const row = () => comms.runtime.db.select().from(deliveries).get()!;
    await eventually(() => row().attempts === 1 && row().status === "queued");
    const failed = row();
    for (const status of ["deferred", "sending"] as const)
      comms.runtime.db.insert(deliveries).values({ ...failed, id: status, status, nextAttemptAt: Date.now() + 3_600_000, leaseUntil: Date.now() + 3_600_000 }).run();
    await comms.execute("mutation", "revokeClient", { name: "revoked" });
    expect(comms.runtime.db.select().from(deliveries).all().map(row => row.status)).toEqual(["suppressed", "suppressed", "suppressed"]);
    expect(comms.runtime.db.select().from(messages).get()?.status).toBe("failed");
    expect((await comms.api("GET", `/api/v1/messages/${sent.json.value.id}`, token)).status).toBe(401);
    await comms.execute("mutation", "retryDelivery", { id: failed.id });
    await eventually(() => row().status === "suppressed");
    expect(comms.calls).toHaveLength(1);
  } finally { await comms.stop(); }
});

test("dispatch rechecks client state between serial email calls in a claimed batch", async () => {
  const comms = await startComms("revocation-batch");
  try {
    const token = (await comms.execute("mutation", "registerClient", { name: "batch", displayName: "Fixture", allowExternalRecipients: true })).token;
    let revocations = 0;
    comms.providers.email = async ({ body }) => {
      if (++revocations === 1) await comms.execute("mutation", "revokeClient", { name: "batch" });
      return Response.json({ success: true, result: { delivered: [body.to] } });
    };
    const sent = await comms.api("POST", "/api/v1/messages", token, { ...base, to: ["me", "second@example.test"], wait_ms: 0 });
    await eventually(() => comms.runtime.db.select().from(deliveries).all().every(row => row.status === "suppressed"));
    expect(sent.status).toBe(202);
    expect(comms.runtime.db.select().from(messages).get()?.status).toBe("failed");
    expect(comms.calls).toHaveLength(1);
  } finally { await comms.stop(); }
});

test("provider bodies and exception text are absent from client message reads", async () => {
  const comms = await startComms("provider-privacy");
  try {
    const token = (await comms.execute("mutation", "registerClient", { name: "private", displayName: "Fixture" })).token;
    await comms.execute("mutation", "upsertDestination", { id: "me", label: "Me", email: "owner@example.test", ntfy: true, poke: true });
    for (const channel of ["email", "poke", "ntfy"] as const) {
      for (const kind of ["response", "exception"]) {
        comms.providers[channel] = () => {
          if (kind === "exception") throw new Error("private-body-and-token");
          return new Response("private-body-and-token", { status: 401 });
        };
        const sent = await comms.api("POST", "/api/v1/messages", token, { ...base, channels: [channel], idempotency_key: `${channel}-${kind}` });
        const view = await comms.api("GET", `/api/v1/messages/${sent.json.value.id}`, token);
        expect(view.json.value.deliveries[0].last_error).toBeTruthy();
        expect(JSON.stringify(view.json)).not.toContain("private-body-and-token");
      }
    }
  } finally { await comms.stop(); }
});
