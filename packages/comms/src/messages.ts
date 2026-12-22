import { isBase64, isHeaderText, isMimeType, isContentId } from "../worker/src/mail-rules";
import * as v from "valibot";
import { and, asc, count, desc, eq, gt, inArray, isNull, lt } from "bedrock";
import type { FunctionContext } from "bedrock";
import { CHANNEL_IDS, type ChannelId } from "./channels/types";
import { emailTransport, MAX_MESSAGE_BYTES, MAX_RECIPIENTS, MAX_VERIFIED_MESSAGE_BYTES } from "./channels/email";
import type { Env } from "./env";
import { CommsError } from "./errors";
import { isUlid, ulid } from "./ids";
import { planRoutes } from "./routing";
import { deferForQuiet } from "./quiet";
import { readQuiet, readRouting } from "./settings";
import { attachments as attachmentBucket } from "./storage";
import { clients, deliveries, destinationLinks, destinations, messageFiles, messages, type Client, type Delivery, type DeliveryStatus, type LinkChannel, type Message, type MessageStatus } from "./schema";

type Db = FunctionContext["db"];
const KB = 1024, MIB = 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 4 * MIB;
export const MAX_WAIT_MS = 15_000;
export const COMMS_CLIENT = "comms";

function isJsonObject(value: unknown): value is Record<string, unknown> {
  const visiting = new Set<object>();
  const json = (value: unknown): boolean => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object" || visiting.has(value)) return false;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
    visiting.add(value);
    const valid = Object.values(value).every(json);
    visiting.delete(value);
    return valid;
  };
  return !!value && typeof value === "object" && !Array.isArray(value) && json(value);
}

const attachmentSchema = v.pipe(v.strictObject({
  filename: v.pipe(v.string(), v.check(isHeaderText, "must not contain header control characters"), v.trim(), v.minLength(1), v.maxLength(200)),
  type: v.optional(v.pipe(v.string(), v.maxLength(200), v.check(isMimeType, "must be a MIME type such as text/calendar; method=REQUEST")), "application/octet-stream"),
  content: v.pipe(v.string(), v.check(isBase64, "must be canonical padded base64 without whitespace")),
  disposition: v.optional(v.picklist(["attachment", "inline"]), "attachment"),
  content_id: v.optional(v.pipe(v.string(), v.maxLength(200), v.check(isContentId, "must be a nonempty MIME Content-ID without spaces or angle brackets"))),
}), v.forward(v.check(file => file.disposition !== "inline" || !!file.content_id, "is required for inline attachments"), ["content_id"]));

/** Strict on purpose: a misspelled field (say `body` for `text`) fails loudly instead of being dropped. */
export const sendSchema = v.strictObject({
  to: v.pipe(v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(320))), v.minLength(1), v.maxLength(MAX_RECIPIENTS)),
  subject: v.pipe(v.string(), v.check(isHeaderText, "must not contain header control characters"), v.trim(), v.minLength(1), v.maxLength(200)),
  text: v.pipe(v.string(), v.minLength(1), v.maxBytes(100 * KB)),
  html: v.nullish(v.pipe(v.string(), v.maxBytes(500 * KB)), null),
  urgency: v.optional(v.picklist(["low", "normal", "high"]), "normal"),
  channels: v.nullish(v.pipe(v.array(v.picklist(CHANNEL_IDS)), v.minLength(1)), null),
  idempotency_key: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  untrusted: v.optional(v.boolean(), false),
  reply_allowed: v.optional(v.boolean(), false),
  attachments: v.optional(v.pipe(v.array(attachmentSchema), v.maxLength(20)), []),
  metadata: v.nullish(v.custom<Record<string, unknown>>(isJsonObject, "must be a plain JSON object"), null),
  wait_ms: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(MAX_WAIT_MS)), 0),
});
export type SendInput = v.InferOutput<typeof sendSchema>;

export function parse<S extends v.GenericSchema>(schema: S, value: unknown): v.InferOutput<S> {
  const result = v.safeParse(schema, value);
  if (result.success) return result.output;
  const issue = result.issues[0];
  const path = v.getDotPath(issue) ?? "body";
  throw new CommsError("INVALID_ARGS", `Invalid ${path}: ${issue.message}`, `Fix ${path}: ${issue.message}. GET /agents.md lists every field and limit.`, 400);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}
const sha256 = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

export interface PreparedFile { filename: string; mime: string; disposition: "attachment" | "inline"; contentId: string | null; bytes: Uint8Array<ArrayBuffer> }
export interface Prepared { input: SendInput; files: PreparedFile[]; payloadHash: string; bodyBytes: number }

/** CPU work (base64 decode, hashing) happens here, before any slot is taken. */
export function prepare(input: SendInput): Prepared {
  const files = input.attachments.map(file => ({ filename: file.filename, mime: file.type, disposition: file.disposition,
    contentId: file.content_id ?? null, bytes: Uint8Array.from(Buffer.from(file.content, "base64")) }));
  const attachmentBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (attachmentBytes > MAX_ATTACHMENT_BYTES)
    throw new CommsError("MESSAGE_TOO_LARGE", `Attachments total ${attachmentBytes} bytes; the limit is ${MAX_ATTACHMENT_BYTES}.`, "Send smaller attachments or link to the file instead.", 413);
  const { wait_ms: _wait, attachments: _files, ...rest } = input;
  const payloadHash = sha256(stableJson({ ...rest, attachments: files.map(file => ({ ...file, bytes: sha256(file.bytes) })) }));
  // Conservative raw MIME upper bound: CRLF normalization, base64, 76-column
  // folding, multipart boundaries, encoded headers and RFC 2231 filenames.
  const encodedSize = (bytes: number) => { const chars = 4 * Math.ceil(bytes / 3); return chars + 2 * Math.ceil(chars / 76); };
  const textSize = (value: string) => encodedSize(Buffer.byteLength(value.replace(/\r\n|\r|\n/g, "\r\n")));
  const bodyBytes = 8192 + textSize(input.text) + textSize(input.html ?? "") + files.reduce((total, file) =>
    total + encodedSize(file.bytes.byteLength) + 2048 + 4 * Buffer.byteLength(file.filename), 0);
  return { input, files, payloadHash, bodyBytes };
}

/** Maps the caller to a client row: tokens map by id; a creator's browser session acts as the built-in "comms" client. */
export function resolveClient(db: Db, ctx: Pick<FunctionContext, "token" | "user">): Client {
  if (ctx.token?.caller) {
    const client = db.select().from(clients).where(eq(clients.name, ctx.token.caller)).get();
    if (client && !client.revokedAt) return client;
    throw new CommsError("UNKNOWN_CLIENT", `The comms owner revoked ${ctx.token.caller}.`, "Ask the comms owner to allow this pebble again.", 401);
  }
  if (ctx.token) {
    const client = db.select().from(clients).where(and(eq(clients.tokenId, ctx.token.id), isNull(clients.revokedAt))).get();
    if (!client) throw new CommsError("UNKNOWN_CLIENT", "This token does not belong to an active comms client.", "Run bedrock connect <your pebble> comms, or register a client that is not a pebble and use the token it returns.", 401);
    return client;
  }
  if (!ctx.user) throw new CommsError("UNAUTHENTICATED", "No client credentials were sent.", "Send Authorization: Bearer <brk_ token> from registerClient.", 401);
  return db.select().from(clients).where(eq(clients.name, COMMS_CLIENT)).get()!;
}

function checkRate(db: Db, client: Client, now: number) {
  for (const [limit, window, label] of [[client.ratePerHour, 3_600_000, "hour"], [client.ratePerDay, 86_400_000, "day"]] as const) {
    const since = now - window;
    const where = and(eq(messages.clientId, client.id), gt(messages.createdAt, since));
    const used = db.select({ n: count() }).from(messages).where(where).get()!.n;
    if (used < limit) continue;
    // The window frees up when the message that put us at the limit ages out.
    const oldest = db.select({ at: messages.createdAt }).from(messages).where(where).orderBy(asc(messages.createdAt)).limit(1).offset(used - limit).get();
    const retryAfter = Math.max(1000, (oldest?.at ?? now) + window - now);
    throw new CommsError("RATE_LIMITED", `Client ${client.name} sent ${used} messages in the last ${label} (limit ${limit}).`,
      `Wait retry_after_ms (${retryAfter} ms), or ask the owner to run bun run admin client update ${client.name} --rate-hour N${label === "day" ? " --rate-day N" : ""}.`, 429, { retry_after_ms: retryAfter });
  }
}

export function deriveStatus(statuses: DeliveryStatus[]): MessageStatus {
  if (statuses.some(s => s === "queued" || s === "sending" || s === "deferred")) return "queued";
  const settled = statuses.filter(s => s !== "suppressed");
  if (!settled.length || settled.every(s => s === "failed")) return "failed";
  return settled.every(s => s === "sent") ? "sent" : "partial";
}
export function refreshStatus(db: Db, messageIds: string[]) {
  for (const id of new Set(messageIds)) {
    const statuses = db.select({ status: deliveries.status }).from(deliveries).where(eq(deliveries.messageId, id)).all().map(row => row.status);
    db.update(messages).set({ status: deriveStatus(statuses) }).where(eq(messages.id, id)).run();
  }
}

/** Runs inside one write slot: idempotency, rate limit, routing and inserts commit together or not at all. */
export async function enqueue(ctx: FunctionContext, client: Client, prepared: Prepared, env: Env, now = Date.now()) {
  const { db } = ctx;
  const { input } = prepared;
  const existing = db.select().from(messages).where(and(eq(messages.clientId, client.id), eq(messages.idempotencyKey, input.idempotency_key))).get();
  if (existing) {
    if (existing.payloadHash !== prepared.payloadHash) throw new CommsError("IDEMPOTENCY_CONFLICT", `idempotency_key "${input.idempotency_key}" was already used with a different payload.`,
      "Reuse a key only to retry the identical request; use a new key for a new message.", 409, { message_id: existing.id });
    return { ...sendResult(db, existing.id), duplicate: true };
  }
  checkRate(db, client, now);
  const destinationMap = new Map(db.select().from(destinations).all().map(row => [row.id, row]));
  const links = new Map<string, Map<LinkChannel, string>>();
  for (const row of db.select().from(destinationLinks).where(eq(destinationLinks.status, "active")).all()) {
    const channels = links.get(row.destinationId) ?? new Map<LinkChannel, string>();
    channels.set(row.channel, row.externalId);
    links.set(row.destinationId, channels);
  }
  const plan = planRoutes({ to: input.to, channels: input.channels as ChannelId[] | null, urgency: input.urgency, client,
    destinations: destinationMap, links, policy: readRouting(db), env, now });
  if (plan.emailTargets.length > MAX_RECIPIENTS)
    throw new CommsError("INVALID_ARGS", `This message resolves to ${plan.emailTargets.length} email recipients; the limit is ${MAX_RECIPIENTS}.`, `Limit the to field to at most ${MAX_RECIPIENTS} resolved email recipients, splitting into several messages if needed.`, 400);
  const sizeLimit = emailTransport(env) !== "relay" && plan.allEmailVerified ? MAX_VERIFIED_MESSAGE_BYTES : MAX_MESSAGE_BYTES;
  if (plan.emailTargets.length && prepared.bodyBytes > sizeLimit)
    throw new CommsError("MESSAGE_TOO_LARGE", `The email would be about ${prepared.bodyBytes} bytes; the limit is ${sizeLimit}.`, "Shorten the body or drop attachments.", 413);

  const id = ulid(now);
  db.insert(messages).values({ id, clientId: client.id, idempotencyKey: input.idempotency_key, payloadHash: prepared.payloadHash,
    to: input.to, subject: input.subject, text: input.text, html: input.html, urgency: input.urgency,
    channelsRequested: input.channels as ChannelId[] | null, untrusted: input.untrusted, replyAllowed: input.reply_allowed,
    metadata: input.metadata, createdAt: now }).run();
  for (const file of prepared.files) {
    const stored = await ctx.storage.put(attachmentBucket, new Blob([file.bytes], { type: file.mime }), { name: file.filename, mime: file.mime });
    db.insert(messageFiles).values({ messageId: id, fileId: stored.id, filename: file.filename, mime: file.mime, disposition: file.disposition, contentId: file.contentId }).run();
  }
  const quiet = readQuiet(db);
  for (const delivery of plan.deliveries) {
    // Quiet hours hold non-urgent push notifications until morning; the dispatcher re-checks on every attempt.
    const until = delivery.error ? null : deferForQuiet(delivery.channel, input.urgency, now, quiet);
    db.insert(deliveries).values({ id: ulid(now), messageId: id, channel: delivery.channel, target: delivery.target,
      status: delivery.error ? "failed" : until ? "deferred" : "queued", nextAttemptAt: until ?? now,
      lastError: delivery.error ?? null, createdAt: now, updatedAt: now }).run();
  }
  refreshStatus(db, [id]);
  return { ...sendResult(db, id), duplicate: false };
}

export function sendResult(db: Db, id: string) {
  const message = db.select({ status: messages.status }).from(messages).where(eq(messages.id, id)).get()!;
  const rows = db.select().from(deliveries).where(eq(deliveries.messageId, id)).orderBy(asc(deliveries.id)).all();
  return { id, status: message.status, deliveries: rows.map(row => ({ channel: row.channel, target: row.target, status: row.status,
    ...(row.lastError ? { error: { code: row.lastError.code, message: row.lastError.message, ...(row.lastError.hint ? { hint: row.lastError.hint } : {}) } } : {}) })) };
}
export const settled = (result: ReturnType<typeof sendResult>) => result.deliveries.every(d => d.status !== "queued" && d.status !== "sending");

export function deliveryView(row: Delivery) {
  return { id: row.id, channel: row.channel, target: row.target, status: row.status, attempts: row.attempts,
    next_attempt_at: row.nextAttemptAt, sent_at: row.sentAt, acknowledged_at: row.acknowledgedAt, provider_ref: row.providerRef, last_error: row.lastError };
}
export function messageView(db: Db, message: Message, client: Pick<Client, "name">, body: boolean) {
  const rows = db.select().from(deliveries).where(eq(deliveries.messageId, message.id)).orderBy(asc(deliveries.id)).all();
  const files = body ? db.select().from(messageFiles).where(eq(messageFiles.messageId, message.id)).all() : [];
  return {
    id: message.id, client: client.name, status: message.status, to: message.to, subject: message.subject, urgency: message.urgency,
    channels_requested: message.channelsRequested, untrusted: message.untrusted, reply_allowed: message.replyAllowed,
    idempotency_key: message.idempotencyKey, metadata: message.metadata, created_at: message.createdAt, body_purged_at: message.bodyPurgedAt,
    ...(body ? { text: message.text, html: message.html, attachments: files.map(f => ({ file_id: f.fileId, filename: f.filename, type: f.mime, disposition: f.disposition, content_id: f.contentId })) } : {}),
    deliveries: rows.map(deliveryView),
  };
}

export const listSchema = v.strictObject({
  status: v.optional(v.picklist(["queued", "partial", "sent", "failed"])),
  limit: v.optional(v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(1), v.maxValue(100)), "20"),
  cursor: v.optional(v.pipe(v.string(), v.check(isUlid, "must be a cursor returned as next_cursor"))),
});

/** Newest first; the cursor is the last id of the previous page (ULIDs sort by time). */
export function listMessages(db: Db, filter: { clientId?: string; status?: MessageStatus; channel?: ChannelId; cursor?: string; limit: number }) {
  const where = and(
    filter.clientId ? eq(messages.clientId, filter.clientId) : undefined,
    filter.channel ? inArray(messages.id, db.select({ id: deliveries.messageId }).from(deliveries).where(eq(deliveries.channel, filter.channel))) : undefined,
    filter.status ? eq(messages.status, filter.status) : undefined,
    filter.cursor ? lt(messages.id, filter.cursor) : undefined,
  );
  const rows = db.select().from(messages).where(where).orderBy(desc(messages.id)).limit(filter.limit + 1).all();
  const page = rows.slice(0, filter.limit);
  const names = new Map(db.select({ id: clients.id, name: clients.name }).from(clients)
    .where(inArray(clients.id, [...new Set(page.map(row => row.clientId))])).all().map(row => [row.id, row.name]));
  return { messages: page.map(row => messageView(db, row, { name: names.get(row.clientId) ?? "?" }, false)),
    next_cursor: rows.length > filter.limit ? page.at(-1)!.id : null };
}
