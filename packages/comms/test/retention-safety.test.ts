import { afterAll, expect, test } from "bun:test";
import { runRetention } from "../src/retention";
import { inbound, messageFiles, messages } from "../src/schema";
import { attachments, inboundRaw } from "../src/storage";
import { cleanup, owner, startComms } from "./helpers";

afterAll(cleanup);

test("missing raw and attachment metadata does not roll back unrelated retention purges", async () => {
  const comms = await startComms("retention-missing");
  try {
    const token = (await comms.execute("mutation", "createInboundToken")).token;
    for (let i = 0; i < 2; i++) {
      const sent = await comms.api("POST", "/api/v1/messages", "session", { to: ["me"], subject: "Fixture", text: "Body", channels: ["email"],
        reply_allowed: true, idempotency_key: `retention-${i}`, wait_ms: 1000, attachments: [{ filename: "fixture.txt", content: "AA==" }] });
      const response = await comms.api("POST", "/api/v1/inbound/email", token, { from: "owner@example.test", to: `comms+${sent.json.value.id}@notify.example.test`,
        subject: "Reply", text: "Reply", headers: {}, raw_base64: Buffer.from(`Subject: Fixture\r\n\r\nReply ${i}`).toString("base64") });
      expect(response.json.value.accepted).toBe(true);
    }
    const reply = comms.runtime.db.select().from(inbound).get()!;
    const attachment = comms.runtime.db.select().from(messageFiles).get()!;
    await comms.runtime.execute.detached(new Request("http://localhost"), ctx => ctx.write(async ({ storage }) => {
      await storage.delete(inboundRaw, reply.rawFileId!);
      await storage.delete(attachments, attachment.fileId);
    }), { user: owner });
    await comms.runtime.execute.detached(new Request("http://localhost"), ctx => ctx.write(fctx => runRetention(fctx, Date.now() + 91 * 86_400_000)), { user: null });
    const purged = comms.runtime.db.select().from(messages).all();
    expect(purged).toHaveLength(2);
    expect(purged.every(row => row.bodyPurgedAt !== null && row.text === "")).toBe(true);
    expect(comms.runtime.db.select().from(inbound).all().every(row => row.rawFileId === null && row.subject === "" && row.text === "")).toBe(true);
    expect(comms.runtime.db.select().from(messageFiles).all()).toHaveLength(0);
  } finally { await comms.stop(); }
});
