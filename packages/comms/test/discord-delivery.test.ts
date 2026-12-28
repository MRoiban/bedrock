import { afterAll, expect, test } from "bun:test";
import { eq } from "bedrock";
import { channelHealth } from "../src/health";
import { deliveries, destinationLinks } from "../src/schema";
import { cleanup, eventually, startComms } from "./helpers";

afterAll(cleanup);
let sequence = 0;
const body = (extra: Record<string, unknown> = {}) => ({ to: ["person"], subject: "A reminder", text: "Starts at 10:00", channels: ["discord"],
  idempotency_key: `discord:${++sequence}`, wait_ms: 3000, ...extra });

async function setup(name: string) {
  const comms = await startComms(`discord-${name}`);
  try {
    const { token } = await comms.execute("mutation", "registerClient", { name: "reminders", displayName: "Reminders", allowedChannels: ["discord"] });
    await comms.execute("mutation", "upsertDestination", { id: "person", label: "Person" });
    // The test runtime exposes its local database. No production-only test mutation is needed.
    comms.runtime.db.insert(destinationLinks).values({ destinationId: "person", channel: "discord", externalId: `user-${name}`, externalName: "Discord person",
      status: "active", linkedAt: Date.now(), updatedAt: Date.now() }).run();
    return { ...comms, token };
  } catch (error) { await comms.stop(); throw error; }
}

test("an active Discord destination opens a DM, posts the notification, and exposes acknowledgment time", async () => {
  const comms = await setup("send");
  try {
    const listed = await comms.api("GET", "/api/v1/destinations", comms.token);
    expect(listed.json.value.destinations.find((row: any) => row.id === "person")).toEqual({ id: "person", label: "Person", channels: ["discord"] });
    expect(JSON.stringify(listed.json)).not.toContain("user-send");
    const ownerList = await comms.api("GET", "/api/v1/destinations", "session");
    expect(JSON.stringify(ownerList.json)).not.toContain("user-send");
    expect(JSON.stringify(ownerList.json)).not.toContain("Discord person");

    const sent = await comms.api("POST", "/api/v1/messages", comms.token, body());
    expect(sent.status).toBe(202);
    expect(sent.json.value).toMatchObject({ status: "sent", deliveries: [{ channel: "discord", target: "user-send", status: "sent" }] });
    const calls = comms.calls.filter(call => call.url.startsWith("https://discord.com/"));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ url: "https://discord.com/api/v10/users/@me/channels", body: { recipient_id: "user-send" } });
    const delivery = comms.runtime.db.select().from(deliveries).where(eq(deliveries.messageId, sent.json.value.id)).get()!;
    expect(calls[1]).toMatchObject({ url: "https://discord.com/api/v10/channels/discord-dm-1/messages", body: {
      content: "[comms · Reminders] A reminder", embeds: [{ description: "Starts at 10:00" }], allowed_mentions: { parse: [] },
      enforce_nonce: true, nonce: new Bun.CryptoHasher("sha256").update(delivery.id).digest().toString("base64url").slice(0, 25),
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "Acknowledge", custom_id: `ack:${delivery.id}` }] }],
    } });
    expect(delivery).toMatchObject({ attempts: 1, providerRef: "discord-msg-1" });
    const read = () => comms.api("GET", `/api/v1/messages/${sent.json.value.id}`, comms.token);
    expect((await read()).json.value.deliveries[0].acknowledged_at).toBeNull();
    // Coder B records the real interaction; the read contract also carries a persisted timestamp.
    const at = Date.now();
    comms.runtime.db.update(deliveries).set({ acknowledgedAt: at }).where(eq(deliveries.id, delivery.id)).run();
    expect((await read()).json.value.deliveries[0].acknowledged_at).toBe(at);
    expect((await comms.api("GET", "/api/v1/messages", comms.token)).json.value.messages[0].deliveries[0].acknowledged_at).toBe(at);
  } finally { await comms.stop(); }
});

test.each([50278, 50007, 10013])("Discord %s disconnects the link and subsequent sends have NO_ROUTE", async code => {
  const comms = await setup(`gone-${code}`);
  try {
    comms.providers.discord = ({ url }) => url.endsWith("/messages") ? Response.json({ code, message: "private message and token" }, { status: 403 }) : Response.json({ id: "dm-gone" });
    const sent = await comms.api("POST", "/api/v1/messages", comms.token, body());
    expect(sent.status).toBe(202);
    const hint = "Ask person to reconnect: run bun run admin destination invite person --channels discord and send them the new link.";
    expect(sent.json.value).toMatchObject({ status: "failed", deliveries: [{ channel: "discord", status: "failed", error: { code: `DISCORD_${code}`, hint } }] });
    const row = comms.runtime.db.select().from(deliveries).where(eq(deliveries.messageId, sent.json.value.id)).get()!;
    const link = comms.runtime.db.select().from(destinationLinks).where(eq(destinationLinks.destinationId, "person")).get()!;
    expect(link).toMatchObject({ status: "disconnected", lastError: { code: `DISCORD_${code}`, hint } });
    expect(link.lastError).toEqual(row.lastError);
    expect(link.lastError!.at).toBe(link.updatedAt);
    expect(JSON.stringify(sent.json)).not.toContain("private message and token");
    expect(channelHealth(comms.runtime.db, comms.env).discord).toBe("ok");
    const again = await comms.api("POST", "/api/v1/messages", comms.token, body({ wait_ms: 0 }));
    expect(again.status).toBe(400);
    expect(again.json.error).toMatchObject({ code: "NO_ROUTE", hint: expect.stringContaining("log") });
    const listed = await comms.api("GET", "/api/v1/destinations", comms.token);
    expect(listed.json.value.destinations.find((row: any) => row.id === "person").channels).toEqual([]);
  } finally { await comms.stop(); }
});

test("quiet hours defer normal Discord delivery on enqueue and dispatch while high urgency sends", async () => {
  const comms = await setup("quiet");
  try {
    const now = new Date();
    const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    const hhmm = (n: number) => `${String(Math.floor(((n + 1440) % 1440) / 60)).padStart(2, "0")}:${String((n + 1440) % 60).padStart(2, "0")}`;
    await comms.execute("mutation", "updateSettings", { quiet: { enabled: true, start: hhmm(minute - 1), end: hhmm(minute + 60), tz: "UTC" } });
    const sent = await comms.api("POST", "/api/v1/messages", comms.token, body({ wait_ms: 0 }));
    expect(sent.status).toBe(202);
    expect(sent.json.value.deliveries).toMatchObject([{ channel: "discord", status: "deferred" }]);
    const row = () => comms.runtime.db.select().from(deliveries).where(eq(deliveries.messageId, sent.json.value.id)).get()!;
    expect(row()).toMatchObject({ attempts: 0, lastError: null });
    expect(row().nextAttemptAt).toBeGreaterThan(Date.now() + 30 * 60_000);
    expect(comms.calls.filter(call => call.url.startsWith("https://discord.com/"))).toHaveLength(0);

    comms.runtime.db.update(deliveries).set({ nextAttemptAt: 0 }).where(eq(deliveries.id, row().id)).run();
    await comms.api("POST", "/api/v1/messages", comms.token, body({ to: ["me"], channels: ["log"], wait_ms: 0 })); // Wake dispatcher.
    await eventually(() => row().status === "deferred" && row().nextAttemptAt > Date.now(), 15000);
    expect(row()).toMatchObject({ attempts: 0, lastError: null });
    expect(comms.calls.filter(call => call.url.startsWith("https://discord.com/"))).toHaveLength(0);

    const urgent = await comms.api("POST", "/api/v1/messages", comms.token, body({ urgency: "high" }));
    expect(urgent.json.value).toMatchObject({ status: "sent", deliveries: [{ channel: "discord", status: "sent" }] });
  } finally { await comms.stop(); }
});
