import { isBase64 } from "../worker/src/mail-rules";
import * as v from "valibot";
import { and, eq, inArray, isNull, or } from "bedrock";
import type { FunctionContext } from "bedrock";
import { mailDomain, type Env } from "./env";
import { CommsError } from "./errors";
import { isUlid, ulid } from "./ids";
import { clients, deliveries, destinations, inbound, messages } from "./schema";
import { readSetting } from "./settings";
import { inboundRaw } from "./storage";

export { INBOUND_PERMISSION } from "./permissions";
export const INBOUND_TOKEN_SETTING = "inboundTokenId";
export const MAX_RAW_BYTES = 5 * 1024 * 1024;
// Raw base64 plus decoded text/HTML and JSON escaping exceed the outgoing limit.
export const MAX_INBOUND_BODY_BYTES = 24 * 1024 * 1024;
const address = v.pipe(v.string(), v.trim(), v.maxLength(320), v.email());
const header = v.nullish(v.pipe(v.string(), v.maxLength(16 * 1024)), null);

export const inboundEmailSchema = v.strictObject({
  from: address, to: address,
  subject: v.pipe(v.string(), v.maxBytes(16 * 1024)),
  text: v.pipe(v.string(), v.maxBytes(MAX_RAW_BYTES)),
  html: v.optional(v.pipe(v.string(), v.maxBytes(MAX_RAW_BYTES))),
  headers: v.strictObject({ "message-id": header, "in-reply-to": header, references: header }),
  raw_base64: v.pipe(v.string(), v.minLength(4), v.maxLength(Math.ceil(MAX_RAW_BYTES / 3) * 4),
    v.check(isBase64, "must be canonical padded base64 without whitespace")),
});
type Input = v.InferOutput<typeof inboundEmailSchema>;

/** Sessions and unrelated route-capable tokens cannot impersonate the Worker. */
export function requireInboundToken(ctx: FunctionContext) {
  if (!ctx.token || ctx.token.id !== readSetting<string | null>(ctx.db, INBOUND_TOKEN_SETTING, null))
    throw new CommsError("FORBIDDEN", "Inbound email needs the current inbound token.",
      "Mint a token with createInboundToken in Settings and set the Worker's COMMS_INBOUND_TOKEN secret.", 403);
}

export function prepareInbound(input: Input, env: Env = {}) {
  const raw = Uint8Array.from(Buffer.from(input.raw_base64, "base64"));
  if (raw.byteLength > MAX_RAW_BYTES)
    throw new CommsError("MESSAGE_TOO_LARGE", "Raw inbound email exceeds 5 MiB.", "Send a smaller reply or remove attachments.", 413);
  // In-Reply-To wins; the newest References entry is the closest parent.
  const ids = (value: string | null) => (value?.match(/<[^<>\s]+>|[^<>\s]+/g) ?? [])
    .map(id => {
      const [local, domain, extra] = id.replace(/^<|>$/g, "").split("@");
      if (domain !== undefined && (extra !== undefined || domain.toLowerCase() !== mailDomain(env).toLowerCase())) return "";
      return local!.toUpperCase();
    }).filter(isUlid);
  const references = [...new Set([...ids(input.headers["in-reply-to"]), ...ids(input.headers.references).reverse()])].slice(0, 100);
  const fingerprint = new Bun.CryptoHasher("sha256").update(JSON.stringify([input.from.toLowerCase(), input.to.toLowerCase()])).update(raw).digest("hex");
  return { input, raw, references, fingerprint };
}

function matchReply(ctx: FunctionContext, prepared: ReturnType<typeof prepareInbound>, env: Env) {
  const { input, references } = prepared;
  const [local, domain] = input.to.toLowerCase().split("@");
  if (domain !== mailDomain(env).toLowerCase()) return;
  const plus = local!.indexOf("+");
  const clientName = plus < 0 ? local! : local!.slice(0, plus);
  const messageId = plus < 0 ? null : local!.slice(plus + 1).toUpperCase();
  // An explicit plus-address must name that message's client; headers cannot override it.
  if (messageId !== null && !isUlid(messageId)) return;
  const candidates = messageId ? [messageId] : references;
  if (!candidates.length) return;
  const rows = ctx.db.select({ messageId: messages.id, clientId: clients.id }).from(messages)
    .innerJoin(clients, eq(clients.id, messages.clientId)).where(and(
      inArray(messages.id, candidates), eq(messages.replyAllowed, true), isNull(clients.revokedAt),
      messageId ? eq(clients.name, clientName) : or(eq(clients.name, clientName), eq(clients.senderLocalPart, clientName)),
    )).all();
  for (const id of candidates) {
    const row = rows.find(row => row.messageId === id);
    if (row && ctx.db.select({ id: deliveries.id }).from(deliveries)
      .where(and(eq(deliveries.messageId, id), eq(deliveries.channel, "email"))).get()) return row;
  }
}

/** Local storage and row inserts share a transaction, so a failed insert leaves no raw file. */
export async function receiveEmail(ctx: FunctionContext, prepared: ReturnType<typeof prepareInbound>, env: Env) {
  requireInboundToken(ctx);
  const { input, raw, fingerprint } = prepared;
  const registered = ctx.db.select({ email: destinations.email }).from(destinations).all()
    .some(row => row.email?.toLowerCase() === input.from.toLowerCase());
  const match = registered ? matchReply(ctx, prepared, env) : undefined;
  if (!match) {
    // A 2xx avoids bouncing unsolicited mail back to a forged sender.
    console.info(`[comms] inbound dropped: ${registered ? "unmatched_reply" : "unknown_sender"}`);
    return { accepted: false };
  }
  const existing = ctx.db.select({ id: inbound.id }).from(inbound).where(eq(inbound.fingerprint, fingerprint)).get();
  if (existing) return { accepted: true, id: existing.id, duplicate: true };
  const id = ulid();
  const file = await ctx.storage.put(inboundRaw, new Blob([raw]), { name: `${id}.eml`, mime: "message/rfc822" });
  ctx.db.insert(inbound).values({ id, fingerprint, ...match, channel: "email", fromAddr: input.from,
    subject: input.subject, text: input.text, rawFileId: file.id, receivedAt: Date.now() }).run();
  console.info(`[comms] inbound ${id} message ${match.messageId}`);
  return { accepted: true, id };
}
