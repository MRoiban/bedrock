import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { clients, inbound } from "../src/schema";
import { inboundRaw } from "../src/storage";
import { cleanup, home, owner, startComms } from "./helpers";

afterAll(cleanup);
const base = { to: ["me"], subject: "Fixture", text: "Fixture", channels: ["email"], reply_allowed: true, idempotency_key: "fixture", wait_ms: 1000 };

test("concurrent inbound retries return one ID and store one row and raw file", async () => {
  const comms = await startComms("inbound-dedup");
  try {
    const sent = await comms.api("POST", "/api/v1/messages", "session", base);
    const token = (await comms.execute("mutation", "createInboundToken")).token;
    const payload = { from: "owner@example.test", to: `comms+${sent.json.value.id}@notify.example.test`, subject: "Reply", text: "Same reply",
      headers: { "message-id": "<same@test>" }, raw_base64: Buffer.from("Subject: Reply\r\n\r\nSame reply").toString("base64") };
    const responses = await Promise.all(Array.from({ length: 5 }, () => comms.api("POST", "/api/v1/inbound/email", token, payload)));
    expect(responses.every(response => response.status === 200 && response.json.value.accepted)).toBe(true);
    expect(new Set(responses.map(response => response.json.value.id)).size).toBe(1);
    expect(responses.filter(response => response.json.value.duplicate === true)).toHaveLength(4);
    expect(comms.runtime.db.select().from(inbound).all()).toHaveLength(1);
    const files = await comms.runtime.execute.detached(new Request("http://localhost"), ctx =>
      ctx.read(({ storage }) => storage.list(inboundRaw, { limit: 100 })), { user: owner });
    expect(files).toHaveLength(1);
    // Identical threading headers on distinct raw mail still represent a new reply.
    const changed = await comms.api("POST", "/api/v1/inbound/email", token, { ...payload, raw_base64: Buffer.from("Subject: Reply\r\n\r\nDifferent reply").toString("base64") });
    expect(changed.json.value.id).not.toBe(responses[0]!.json.value.id);
    expect(comms.runtime.db.select().from(inbound).all()).toHaveLength(2);
    // The unique constraint is the final guard, beyond the route's lookup.
    const row = comms.runtime.db.select().from(inbound).get()!;
    const { sequence, ...copy } = row;
    expect(() => comms.runtime.db.insert(inbound).values({ ...copy, id: "01K7YYFEP30000000000000001" }).run()).toThrow();
  } finally { await comms.stop(); }
});

test("feed order survives independent database writers, legacy cursors and deletion of all rows", async () => {
  const name = "feed-sequence";
  const comms = await startComms(name);
  const replica = new Database(join(home, name, "db.sqlite"));
  try {
    const client = comms.runtime.db.select().from(clients).get()!;
    const first = "01K7YYFEP3ZZZZZZZZZZZZZZZZ", second = "01K7YYFEP30000000000000000", third = "01K7YYFEP30000000000000001";
    const insert = replica.query("INSERT INTO inbound (id, client_id, channel, from_addr, subject, text, received_at) VALUES (?, ?, 'email', 'owner@example.test', 'Fixture', 'Reply', ?)");
    insert.run(first, client.id, Date.now());
    const page = await comms.api("GET", "/api/v1/inbound", "session");
    const cursor = page.json.value.next_cursor;
    expect(cursor).toStartWith("in1_");
    insert.run(second, client.id, Date.now());
    expect(second < first).toBe(true);
    for (const previous of [cursor, first]) {
      const next = await comms.api("GET", `/api/v1/inbound?cursor=${previous}`, "session");
      expect(next.json.value.replies.map((reply: { id: string }) => reply.id)).toEqual([second]);
    }
    // If a legacy cursor's row is gone, replay its timestamp conservatively.
    replica.query("DELETE FROM inbound WHERE id = ?").run(first);
    expect((await comms.api("GET", `/api/v1/inbound?cursor=${first}`, "session")).json.value.replies[0].id).toBe(second);
    const consumed = (await comms.api("GET", "/api/v1/inbound", "session")).json.value.next_cursor;
    replica.exec("DELETE FROM inbound");
    insert.run(third, client.id, Date.now());
    expect((await comms.api("GET", `/api/v1/inbound?cursor=${consumed}`, "session")).json.value.replies[0].id).toBe(third);
  } finally { replica.close(); await comms.stop(); }
});

test("every API GET rejects unknown or repeated parameters and invalid cursors have a repair hint", async () => {
  const comms = await startComms("query-validation");
  try {
    for (const path of ["/api/v1/messages?limti=1", "/api/v1/messages?limit=1&limit=2", "/api/v1/inbound?limit=1",
      "/api/v1/destinations?typo=1", "/api/v1/messages/fixture?typo=1"]) {
      const result = await comms.api("GET", path, "session");
      expect(result.status).toBe(400);
      expect(result.json.error).toMatchObject({ code: "INVALID_ARGS", hint: expect.any(String) });
    }
    for (const path of ["/api/v1/messages?cursor=garbage", "/api/v1/messages?cursor=" + "Z".repeat(26),
      ...["", "garbage", "in1_MA", "in1_LTE", "in1_MDE", "in1_MQ!", "null"].map(cursor => `/api/v1/inbound?cursor=${cursor}`)]) {
      const result = await comms.api("GET", path, "session");
      expect(result.status).toBe(400);
      expect(result.json.error).toMatchObject({ code: "INVALID_ARGS", hint: expect.stringContaining("next_cursor") });
    }
  } finally { await comms.stop(); }
});
