import { and, inArray, isNull, lt, or } from "bedrock";
import type { FunctionContext } from "bedrock";
import { attachments, inboundRaw } from "./storage";
import { deliveries, inbound, messageFiles, messages, invites, oauthStates } from "./schema";
import { readRetention } from "./settings";

const DAY = 86_400_000;

/** Purges bodies, attachments and raw replies after `bodyDays`, then rows after `rowDays`. One write transaction. */
export async function runRetention(ctx: Pick<FunctionContext, "db" | "storage">, now = Date.now()) {
  const { db } = ctx;
  const { bodyDays, rowDays } = readRetention(db);
  const purge = db.select({ id: messages.id }).from(messages)
    .where(and(lt(messages.createdAt, now - bodyDays * DAY), isNull(messages.bodyPurgedAt))).all().map(row => row.id);
  const expired = db.select({ id: messages.id }).from(messages).where(lt(messages.createdAt, now - rowDays * DAY)).all().map(row => row.id);
  const withFiles = [...new Set([...purge, ...expired])];
  for (let i = 0; i < withFiles.length; i += 500) {
    const chunk = withFiles.slice(i, i + 500);
    for (const file of db.select().from(messageFiles).where(inArray(messageFiles.messageId, chunk)).all())
      await ctx.storage.delete(attachments, file.fileId).catch(ignoreMissing);
    db.delete(messageFiles).where(inArray(messageFiles.messageId, chunk)).run();
  }
  for (let i = 0; i < purge.length; i += 500)
    db.update(messages).set({ text: "", html: null, bodyPurgedAt: now }).where(inArray(messages.id, purge.slice(i, i + 500))).run();
  for (let i = 0; i < expired.length; i += 500) {
    const chunk = expired.slice(i, i + 500);
    db.delete(deliveries).where(inArray(deliveries.messageId, chunk)).run();
    db.delete(messages).where(inArray(messages.id, chunk)).run();
  }
  const oldReplies = db.select({ id: inbound.id, rawFileId: inbound.rawFileId }).from(inbound)
    .where(lt(inbound.receivedAt, now - bodyDays * DAY)).all();
  for (const reply of oldReplies) if (reply.rawFileId) await ctx.storage.delete(inboundRaw, reply.rawFileId).catch(ignoreMissing);
  for (let i = 0; i < oldReplies.length; i += 500)
    db.update(inbound).set({ subject: "", text: "", rawFileId: null }).where(inArray(inbound.id, oldReplies.slice(i, i + 500).map(row => row.id))).run();
  db.delete(inbound).where(lt(inbound.receivedAt, now - rowDays * DAY)).run();
  db.delete(oauthStates).where(lt(oauthStates.expiresAt, now - DAY)).run();
  db.delete(invites).where(or(lt(invites.expiresAt, now - 90 * DAY), lt(invites.revokedAt, now - 90 * DAY))).run();
  return { purged: purge.length, deleted: expired.length };
}

function ignoreMissing(error: unknown) {
  if ((error as { code?: string } | null)?.code !== "FILE_NOT_FOUND") throw error;
}
