import { and, asc, detached, eq, gt, gte } from "bedrock";
import type { DetachedContext, DetachedRouteDefinition, FunctionContext } from "bedrock";
import type { DispatcherDeps } from "./dispatcher";
import { admitCaller } from "./clients";
import { feedCursor, parseFeedCursor } from "./cursors";
import { ulidTime } from "./ids";
import { CommsError, guarded, ok } from "./errors";
import { inboundEmailSchema, MAX_INBOUND_BODY_BYTES, prepareInbound, receiveEmail, requireInboundToken } from "./inbound";
import { listMessages, listSchema, messageView, parse, prepare, resolveClient, sendResult, sendSchema, settled, enqueue } from "./messages";
import { clients, destinationLinks, destinations, inbound, messages } from "./schema";
import type { CommsServices } from "./services";

type Ctx = DetachedContext<CommsServices>;
// The largest legitimate body is ~4 MiB of attachments as base64 plus 600 KB of text.
const MAX_BODY_BYTES = 7 * 1024 * 1024;
const POLL_MS = 100;

export { CLIENT_PERMISSIONS } from "./permissions";

async function readJson(request: Request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get("content-length") ?? 0);
  const tooLarge = () => new CommsError("MESSAGE_TOO_LARGE", `Request bodies are limited to ${maxBytes} bytes.`, "Shorten the message or send smaller attachments.", 413);
  if (declared > maxBytes) throw tooLarge();
  const chunks: Uint8Array[] = [];
  const reader = request.body?.getReader();
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { await reader.cancel(); throw tooLarge(); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text); }
  catch { throw new CommsError("INVALID_JSON", "The request body is not valid JSON.", "Send a JSON object with Content-Type: application/json.", 400); }
}

/** Browser sessions (the owner) see everything; tokens see only their own client's rows. */
const scope = (fctx: FunctionContext) => fctx.token ? resolveClient(fctx.db, fctx).id : undefined;
function query(request: Request, allowed: string[]) {
  const params = new URL(request.url).searchParams;
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length > 1)
      throw new CommsError("INVALID_ARGS", `Invalid query parameter ${key}.`,
        `Use ${allowed.length ? `only ${allowed.join(", ")} once each` : "no query parameters"}; remove ${key} and use next_cursor for pagination.`, 400);
  }
  return Object.fromEntries(params);
}

export function apiRoutes(deps: DispatcherDeps) {
  const { "POST /api/v1/inbound/email": email, ...client } = routes(deps);
  // The mail Worker is not a client; every other route first makes sure a connected pebble has one.
  const admitted = Object.entries(client).map(([key, handler]) => [key, async (request: Request, server: unknown, ctx: Ctx) => { await admitCaller(ctx); return handler(request, server, ctx); }]);
  return { "POST /api/v1/inbound/email": email, ...Object.fromEntries(admitted) } as ReturnType<typeof routes>;
}
function routes(deps: DispatcherDeps) {
  return {
    "POST /api/v1/inbound/email": async (request: Request, _server: unknown, ctx: Ctx) => {
      await ctx.read(requireInboundToken);
      const env = deps.env();
      const prepared = prepareInbound(parse(inboundEmailSchema, await readJson(request, MAX_INBOUND_BODY_BYTES)), env);
      return ok(await ctx.write(fctx => receiveEmail(fctx, prepared, env)));
    },
    "POST /api/v1/messages": async (request: Request, _server: unknown, ctx: Ctx) => {
      const input = parse(sendSchema, await readJson(request));
      const prepared = prepare(input);
      const env = deps.env();
      const result = await ctx.write(fctx => enqueue(fctx, resolveClient(fctx.db, fctx), prepared, env));
      if (!result.duplicate) ctx.services.dispatcher.wake();
      let current = result;
      // Bounded confirmation wait; the API never blocks on providers beyond wait_ms (≤ 15 s).
      const deadline = Date.now() + input.wait_ms;
      while (!settled(current) && Date.now() < deadline) {
        await Bun.sleep(Math.min(POLL_MS, deadline - Date.now()));
        current = { ...await ctx.read(({ db }) => sendResult(db, result.id)), duplicate: result.duplicate };
      }
      return ok(current, result.duplicate ? 200 : 202);
    },
    "GET /api/v1/messages": async (request: Request, _server: unknown, ctx: Ctx) => {
      const filter = parse(listSchema, query(request, ["status", "limit", "cursor"]));
      return ok(await ctx.read(fctx => {
        const clientId = scope(fctx);
        return listMessages(fctx.db, { ...(clientId ? { clientId } : {}), ...(filter.status ? { status: filter.status } : {}),
          ...(filter.cursor ? { cursor: filter.cursor } : {}), limit: Number(filter.limit) });
      }));
    },
    "GET /api/v1/messages/:id": async (request: Request, _server: unknown, ctx: Ctx) => {
      query(request, []);
      const id = decodeURIComponent(new URL(request.url).pathname.split("/").pop()!);
      return ok(await ctx.read(fctx => {
        const clientId = scope(fctx);
        const message = fctx.db.select().from(messages).where(and(eq(messages.id, id), clientId ? eq(messages.clientId, clientId) : undefined)).get();
        if (!message) throw new CommsError("NOT_FOUND", `No message ${id} for this client.`, "Use an id returned by POST /api/v1/messages or GET /api/v1/messages.", 404);
        const client = resolveClientName(fctx, message.clientId);
        return messageView(fctx.db, message, { name: client }, true);
      }));
    },
    "GET /api/v1/destinations": async (request: Request, _server: unknown, ctx: Ctx) => {
      query(request, []);
      return ok(await ctx.read(fctx => {
        if (fctx.token) resolveClient(fctx.db, fctx);
        const linked = new Set(fctx.db.select({ destinationId: destinationLinks.destinationId }).from(destinationLinks)
          .where(and(eq(destinationLinks.channel, "discord"), eq(destinationLinks.status, "active"))).all().map(row => row.destinationId));
        return { destinations: fctx.db.select().from(destinations).orderBy(asc(destinations.id)).all().map(row => ({
          id: row.id, label: row.label,
          channels: [...(row.email ? ["email"] : []), ...(row.poke ? ["poke"] : []), ...(row.ntfy ? ["ntfy"] : []), ...(linked.has(row.id) ? ["discord"] : [])],
          // Raw addresses are for the owner only.
          ...(fctx.token ? {} : { email: row.email, email_verified_in_cf: row.emailVerifiedInCf }),
        })) };
      }));
    },
    "GET /api/v1/inbound": async (request: Request, _server: unknown, ctx: Ctx) => {
      const cursor = query(request, ["cursor"]).cursor ?? null;
      const parsed = parseFeedCursor(cursor);
      return ok(await ctx.read(fctx => {
        const clientId = scope(fctx);
        const owned = clientId ? eq(inbound.clientId, clientId) : undefined;
        const legacy = parsed.legacyId ? fctx.db.select({ sequence: inbound.sequence }).from(inbound)
          .where(and(owned, eq(inbound.id, parsed.legacyId))).get() : undefined;
        const sequence = parsed.sequence ?? legacy?.sequence;
        // Expired legacy IDs replay their timestamp (including ties), avoiding loss.
        const after = sequence !== undefined ? gt(inbound.sequence, sequence) : parsed.legacyId ? gte(inbound.receivedAt, ulidTime(parsed.legacyId)) : undefined;
        const rows = fctx.db.select().from(inbound).where(and(owned, after))
          .orderBy(asc(inbound.sequence)).limit(100).all();
        return { replies: rows.filter(row => row.kind === "reply").map(row => ({ id: row.id, message_id: row.messageId, channel: row.channel, from: row.fromAddr,
          subject: row.subject, text: row.text, received_at: row.receivedAt })),
          acks: rows.filter(row => row.kind === "ack").map(row => ({ id: row.id, kind: "ack", channel: "discord", message_id: row.messageId,
            delivery_id: row.deliveryId, destination: row.fromAddr, acknowledged_at: row.receivedAt })), next_cursor: rows.length ? feedCursor(rows.at(-1)!.sequence) : sequence !== undefined ? feedCursor(sequence) : cursor };
      }));
    },
  };
}

function resolveClientName(fctx: FunctionContext, clientId: string) {
  return fctx.db.select({ name: clients.name }).from(clients).where(eq(clients.id, clientId)).get()?.name ?? "?";
}

type Handler = (request: Request, server: unknown, ctx: Ctx) => Promise<Response>;
/** Detached (no slot held across awaits) and guarded (every failure still uses the Bedrock envelope). */
export function detachedRoutes(routes: Record<string, Handler>) {
  // Bedrock types route contexts with an open service map; ours is narrowed to CommsServices.
  return Object.fromEntries(Object.entries(routes).map(([key, handler]) => [key, detached(guarded(handler) as DetachedRouteDefinition["run"])]));
}
