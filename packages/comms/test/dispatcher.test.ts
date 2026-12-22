import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { eq } from "bedrock";
import { nextUtcMidnight } from "../src/channels/email";
import { MAX_ATTEMPTS } from "../src/dispatcher";
import { deliveries, messages } from "../src/schema";
import type { CommsServices } from "../src/services";
import { cleanup, eventually, home, startComms } from "./helpers";

afterAll(cleanup);
const message = { to: ["me"], subject: "s", text: "t", channels: ["email"] };

async function services(comms: Awaited<ReturnType<typeof startComms>>) {
  return comms.runtime.execute.detached(new Request("http://localhost"), ctx => ctx.services as CommsServices, { user: null });
}

test(`retries stop after ${MAX_ATTEMPTS} attempts`, async () => {
  const comms = await startComms("exhaust");
  try {
    comms.providers.email = () => new Response("unavailable", { status: 503 });
    const { json } = await comms.api("POST", "/api/v1/messages", "session", { ...message, idempotency_key: "k" });
    const dispatcher = (await services(comms)).dispatcher;
    const row = () => comms.runtime.db.select().from(deliveries).where(eq(deliveries.messageId, json.value.id)).get()!;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await eventually(() => row().attempts === attempt && row().status !== "sending");
      // Skip the backoff wait instead of sleeping through it.
      comms.runtime.db.update(deliveries).set({ nextAttemptAt: 0 }).where(eq(deliveries.messageId, json.value.id)).run();
      dispatcher.wake();
    }
    await eventually(() => row().status === "failed");
    expect(row()).toMatchObject({ attempts: MAX_ATTEMPTS, lastError: { code: "CF_HTTP_503" } });
    expect(comms.runtime.db.select().from(messages).where(eq(messages.id, json.value.id)).get()!.status).toBe("failed");
  } finally { await comms.stop(); }
});

test("a daily-limit error defers to the next UTC midnight without spending an attempt", async () => {
  const comms = await startComms("defer");
  try {
    comms.providers.email = () => Response.json({ success: false, errors: [{ code: 10004, message: "Daily sending limit reached" }] }, { status: 429 });
    const { json } = await comms.api("POST", "/api/v1/messages", "session", { ...message, idempotency_key: "k", wait_ms: 3000 });
    expect(json.value.deliveries[0]).toMatchObject({ status: "deferred", error: { code: "CF_DAILY_LIMIT" } });
    const row = comms.runtime.db.select().from(deliveries).where(eq(deliveries.messageId, json.value.id)).get()!;
    expect(row).toMatchObject({ attempts: 0, nextAttemptAt: nextUtcMidnight() });
    expect((await (await fetch(comms.url("/health"))).json() as any).channels.email).toBe("failing");
  } finally { await comms.stop(); }
});

test("a send abandoned by a crash is requeued on the next start", async () => {
  let comms = await startComms("recover");
  const { json } = await comms.api("POST", "/api/v1/messages", "session", { ...message, idempotency_key: "k", channels: ["log"] });
  await comms.stop();
  const sqlite = new Database(join(home, "recover", "db.sqlite"));
  // Rewind to what a crash mid-send leaves behind: a claimed row whose lease has run out.
  sqlite.query("UPDATE deliveries SET status = 'sending', lease_until = ?, attempts = 1, sent_at = NULL").run(Date.now() - 1000);
  sqlite.close();
  comms = await startComms("recover");
  try {
    await eventually(() => comms.runtime.db.select().from(deliveries).where(eq(deliveries.messageId, json.value.id)).get()!.status === "sent");
  } finally { await comms.stop(); }
});
