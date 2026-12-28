import * as v from "valibot";
import { and, count, desc, eq, gte, inArray, query, mutation } from "bedrock";
import type { FunctionContext } from "bedrock";
import { CLIENT_PERMISSIONS } from "./api";
import { CHANNEL_IDS, type ChannelId } from "./channels/types";
import type { DispatcherDeps } from "./dispatcher";
import { CommsError } from "./errors";
import { health } from "./health";
import { INBOUND_PERMISSION, INBOUND_TOKEN_SETTING } from "./inbound";
import { createInvite, INVITE_LIFETIME, inviteView, listInvites, revokeInvite } from "./invites";
import { ulid } from "./ids";
import { COMMS_CLIENT, enqueue, listMessages, messageView, prepare, refreshStatus, sendSchema, parse } from "./messages";
import { isEmailAddress } from "./routing";
import { newClient } from "./clients";
import { clients, deliveries, destinationLinks, destinations, invites, LINK_CHANNELS, messages, settings as settingsTable, type Client } from "./schema";
import { DEFAULT_CHANNELS } from "./seed";
import { isValidTimeZone } from "./quiet";
import { readOwnerName, readQuiet, readRetention, readRouting, readSetting, writeSetting } from "./settings";
import type { CommsServices } from "./services";

type Ctx = FunctionContext;
// Bedrock types function contexts with an open service map; narrow it once here.
const wake = (ctx: Ctx) => (ctx.services as CommsServices).dispatcher.wake();
const slug = v.pipe(v.string(), v.trim(), v.toLowerCase(), v.regex(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/, "use 1–32 lowercase letters, digits and hyphens"));
const channelList = v.pipe(v.array(v.picklist(CHANNEL_IDS)), v.minLength(1));

/** Bedrock enforces creators-only access and each query:/mutation: grant before entering these functions. */
function owner(ctx: FunctionContext) {
  if (!ctx.user) throw new CommsError("FORBIDDEN", "Owner functions require a creator.", "Sign in as a creator or use bun run admin login.", 403);
}
const tokenIdSchema = v.optional(v.pipe(v.string(), v.minLength(1)));

/** Token callers cannot mint tokens. Adopt only an unused, live token owned by this same creator. */
function issueToken(ctx: Ctx, name: string, permissions: string[], tokenId?: string) {
  if (!ctx.token) return ctx.tokens.create({ name, permissions });
  if (!tokenId) throw new CommsError("TOKEN_ID_REQUIRED", "A pre-minted service token id is required.", "Use bun run admin to mint and link the token.");
  const token = ctx.tokens.list().find(token => token.id === tokenId);
  if (!token || token.expiresAt !== null && token.expiresAt <= Date.now())
    throw new CommsError("INVALID_TOKEN_ID", "The service token is unknown, revoked, expired, or owned by another creator.", "Use bun run admin to mint a fresh service token as the same creator.");
  if (token.permissions.length !== permissions.length || !permissions.every(permission => token.permissions.includes(permission)))
    throw new CommsError("INVALID_TOKEN_PERMISSIONS", "The service token has the wrong permissions.", "Use bun run admin to mint a token with exactly the required route grants.");
  if (ctx.db.select({ id: clients.id }).from(clients).where(eq(clients.tokenId, tokenId)).get()
    || readSetting<string | null>(ctx.db, INBOUND_TOKEN_SETTING, null) === tokenId)
    throw new CommsError("TOKEN_ALREADY_LINKED", "The service token is already linked.", "Use bun run admin to mint a fresh token for this client or inbound rotation.", 409);
  return { id: tokenId, token: null };
}
function clientByName(ctx: FunctionContext, name: string): Client {
  const client = ctx.db.select().from(clients).where(eq(clients.name, name)).get();
  if (!client) throw new CommsError("NOT_FOUND", `No client named ${name}.`, "Pick a name from the Clients list.", 404);
  return client;
}
const clientView = (row: Client) => ({ ...row, hasToken: !!row.tokenId, tokenId: undefined });
const startOfLocalDay = (now: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };

export function functions(deps: DispatcherDeps) {
  const queries = {
    overview: query((ctx: Ctx) => {
      owner(ctx);
      const now = Date.now();
      const counts = (since: number) => Object.fromEntries(ctx.db.select({ status: messages.status, n: count() }).from(messages)
        .where(gte(messages.createdAt, since)).groupBy(messages.status).all().map(row => [row.status, row.n])) as Record<string, number>;
      const failures = ctx.db.select({ id: deliveries.id, messageId: deliveries.messageId, channel: deliveries.channel, target: deliveries.target,
        lastError: deliveries.lastError, updatedAt: deliveries.updatedAt, subject: messages.subject })
        .from(deliveries).innerJoin(messages, eq(messages.id, deliveries.messageId))
        .where(eq(deliveries.status, "failed")).orderBy(desc(deliveries.updatedAt)).limit(10).all();
      return { health: health(ctx.db, deps.env(), now), today: counts(startOfLocalDay(now)), week: counts(now - 7 * 86_400_000), failures };
    }),
    // `limit` grows with "show more" rather than paging, so the live subscription keeps every visible row fresh.
    messages: query(v.object({
      client: v.optional(v.string()), status: v.optional(v.picklist(["queued", "partial", "sent", "failed"])),
      channel: v.optional(v.picklist(CHANNEL_IDS)), cursor: v.optional(v.string()),
      limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(500)), 50),
    }), (ctx: Ctx, args) => {
      owner(ctx);
      const clientId = args.client ? clientByName(ctx, args.client).id : undefined;
      return listMessages(ctx.db, { ...(clientId ? { clientId } : {}), ...(args.status ? { status: args.status } : {}),
        ...(args.channel ? { channel: args.channel } : {}), ...(args.cursor ? { cursor: args.cursor } : {}), limit: args.limit });
    }),
    message: query(v.object({ id: v.string() }), (ctx: Ctx, { id }) => {
      owner(ctx);
      const message = ctx.db.select().from(messages).where(eq(messages.id, id)).get();
      if (!message) throw new CommsError("NOT_FOUND", `No message ${id}.`, "Pick a message from the list.", 404);
      const client = ctx.db.select().from(clients).where(eq(clients.id, message.clientId)).get();
      return messageView(ctx.db, message, { name: client?.name ?? "?" }, true);
    }),
    clients: query((ctx: Ctx) => { owner(ctx); return ctx.db.select().from(clients).orderBy(clients.name).all().map(clientView); }),
    destinations: query((ctx: Ctx) => {
      owner(ctx);
      const links = ctx.db.select().from(destinationLinks).all();
      return ctx.db.select().from(destinations).orderBy(destinations.id).all().map(row => ({ ...row,
        links: links.filter(link => link.destinationId === row.id).map(({ destinationId: _, ...link }) => link) }));
    }),
    invites: query(v.nullish(v.object({ destination: v.optional(slug) })), (ctx: Ctx, args) => {
      owner(ctx); return listInvites(ctx.db, args?.destination);
    }),
    settings: query((ctx: Ctx) => { owner(ctx); return { ownerName: readOwnerName(ctx.db), routing: readRouting(ctx.db), retention: readRetention(ctx.db), quiet: readQuiet(ctx.db),
      inboundTokenConfigured: !!readSetting<string | null>(ctx.db, INBOUND_TOKEN_SETTING, null) }; }),
  };

  const mutations = {
    createInvite: mutation(v.object({ destination: v.optional(slug),
      label: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64))),
      channels: v.optional(v.pipe(v.array(v.picklist(LINK_CHANNELS)), v.minLength(1), v.maxLength(1))),
      expiresInMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(INVITE_LIFETIME.min), v.maxValue(INVITE_LIFETIME.max))),
    }), (ctx: Ctx, args) => { owner(ctx); return createInvite(ctx.db, args, deps.env()); }),
    revokeInvite: mutation(v.object({ id: v.string() }), (ctx: Ctx, { id }) => { owner(ctx); return revokeInvite(ctx.db, id); }),
    unlinkDestination: mutation(v.object({ id: slug, channel: v.picklist(LINK_CHANNELS) }), (ctx: Ctx, { id, channel }) => {
      owner(ctx);
      const removed = ctx.db.delete(destinationLinks).where(and(eq(destinationLinks.destinationId, id), eq(destinationLinks.channel, channel))).returning().all().length > 0;
      return { id, channel, removed };
    }),
    createInboundToken: mutation(v.nullish(v.object({ tokenId: tokenIdSchema })), (ctx: Ctx, args) => {
      owner(ctx);
      const token = issueToken(ctx, "comms inbound email", [INBOUND_PERMISSION], args?.tokenId);
      const previous = readSetting<string | null>(ctx.db, INBOUND_TOKEN_SETTING, null);
      if (previous) ctx.tokens.revoke(previous);
      writeSetting(ctx.db, INBOUND_TOKEN_SETTING, token.id);
      return { token: token.token };
    }),
    registerClient: mutation(v.object({
      name: slug, displayName: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
      senderLocalPart: v.optional(slug), allowExternalRecipients: v.optional(v.boolean(), false),
      allowedChannels: v.optional(channelList), ratePerHour: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
      ratePerDay: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
      tokenId: tokenIdSchema,
    }), (ctx: Ctx, args) => {
      owner(ctx);
      if (args.name === COMMS_CLIENT) throw new CommsError("INVALID_ARGS", `"${COMMS_CLIENT}" is the built-in client.`, "Choose another name, e.g. the calling pebble's name.");
      if (ctx.db.select().from(clients).where(eq(clients.name, args.name)).get())
        throw new CommsError("INVALID_ARGS", `A client named ${args.name} already exists.`, "Use rotateClientToken for a new token, or pick another name.", 409);
      const token = issueToken(ctx, `comms client: ${args.name}`, CLIENT_PERMISSIONS, args.tokenId);
      const row = ctx.db.insert(clients).values(newClient(args, token.id)).returning().get();
      // The raw token is returned exactly once; only its hash is stored.
      return { client: clientView(row), token: token.token };
    }),
    updateClient: mutation(v.object({
      name: slug, displayName: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64))),
      allowExternalRecipients: v.optional(v.boolean()), allowedChannels: v.optional(channelList),
      ratePerHour: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), ratePerDay: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
    }), (ctx: Ctx, { name, ...changes }) => {
      owner(ctx);
      const client = clientByName(ctx, name);
      const set = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
      if (!Object.keys(set).length) return clientView(client);
      return clientView(ctx.db.update(clients).set(set).where(eq(clients.id, client.id)).returning().get()!);
    }),
    rotateClientToken: mutation(v.object({ name: slug, tokenId: tokenIdSchema }), (ctx: Ctx, { name, tokenId }) => {
      owner(ctx);
      const client = clientByName(ctx, name);
      if (client.name === COMMS_CLIENT || client.revokedAt) throw new CommsError("INVALID_ARGS", `Client ${name} has no token to rotate.`, "Register a new client instead.");
      const token = issueToken(ctx, `comms client: ${name}`, CLIENT_PERMISSIONS, tokenId);
      if (client.tokenId) ctx.tokens.revoke(client.tokenId);
      ctx.db.update(clients).set({ tokenId: token.id }).where(eq(clients.id, client.id)).run();
      return { token: token.token };
    }),
    revokeClient: mutation(v.object({ name: slug }), (ctx: Ctx, { name }) => {
      owner(ctx);
      const client = clientByName(ctx, name);
      if (client.name === COMMS_CLIENT) throw new CommsError("INVALID_ARGS", "The built-in client cannot be revoked.", "Revoke a registered client instead.");
      if (client.tokenId) ctx.tokens.revoke(client.tokenId);
      const at = Date.now();
      ctx.db.update(clients).set({ revokedAt: client.revokedAt ?? at }).where(eq(clients.id, client.id)).run();
      const suppressed = ctx.db.update(deliveries).set({ status: "suppressed", leaseUntil: null, updatedAt: at,
        lastError: { code: "CLIENT_REVOKED", message: "The owner revoked this client.", hint: "Register an active client before sending new messages.", at } })
        .where(and(inArray(deliveries.status, ["queued", "deferred", "sending"]), inArray(deliveries.messageId,
          ctx.db.select({ id: messages.id }).from(messages).where(eq(messages.clientId, client.id)))))
        .returning({ messageId: deliveries.messageId }).all();
      refreshStatus(ctx.db, suppressed.map(row => row.messageId));
      return { revoked: true };
    }),
    upsertDestination: mutation(v.object({
      id: slug, label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
      email: v.nullish(v.pipe(v.string(), v.trim(), v.check(isEmailAddress, "must be an email address"))),
      poke: v.optional(v.boolean(), false), ntfy: v.optional(v.boolean(), false),
    }), (ctx: Ctx, args) => {
      owner(ctx);
      const existing = ctx.db.select().from(destinations).where(eq(destinations.id, args.id)).get();
      const email = args.email ?? null;
      // A changed address has not been verified in Cloudflare yet.
      const verified = !!existing && existing.email === email && existing.emailVerifiedInCf;
      const values = { label: args.label, email, poke: args.poke, ntfy: args.ntfy, emailVerifiedInCf: verified };
      return ctx.db.insert(destinations).values({ id: args.id, ...values, createdAt: Date.now() })
        .onConflictDoUpdate({ target: destinations.id, set: values }).returning().get();
    }),
    removeDestination: mutation(v.object({ id: slug }), (ctx: Ctx, { id }) => {
      owner(ctx);
      if (id === "me") throw new CommsError("INVALID_ARGS", `"me" is the default destination.`, "Edit it instead of removing it.");
      ctx.db.delete(destinationLinks).where(eq(destinationLinks.destinationId, id)).run();
      const now = Date.now();
      const open = ctx.db.select().from(invites).where(eq(invites.destinationId, id)).all().filter(row => inviteView(row, now).state === "active");
      if (open.length) ctx.db.update(invites).set({ revokedAt: now }).where(inArray(invites.id, open.map(row => row.id))).run();
      ctx.db.delete(destinations).where(eq(destinations.id, id)).run();
      return { removed: true };
    }),
    markEmailVerified: mutation(v.object({ id: slug, verified: v.optional(v.boolean(), true) }), (ctx: Ctx, { id, verified }) => {
      owner(ctx);
      const row = ctx.db.update(destinations).set({ emailVerifiedInCf: verified }).where(eq(destinations.id, id)).returning().get();
      if (!row) throw new CommsError("NOT_FOUND", `No destination ${id}.`, "Create it with upsertDestination first.", 404);
      return row;
    }),
    retryDelivery: mutation(v.object({ id: v.string() }), (ctx: Ctx, { id }) => {
      owner(ctx);
      const row = ctx.db.update(deliveries).set({ status: "queued", attempts: 0, nextAttemptAt: Date.now(), leaseUntil: null, updatedAt: Date.now() })
        .where(and(eq(deliveries.id, id), inArray(deliveries.status, ["failed", "queued", "deferred", "suppressed"]))).returning().get();
      if (!row) throw new CommsError("NOT_FOUND", `No retryable delivery ${id}.`, "Only failed, queued, deferred or cancelled deliveries can be retried; one being sent right now cannot.", 404);
      refreshStatus(ctx.db, [row.messageId]);
      wake(ctx);
      return { id, status: row.status };
    }),
    cancelDelivery: mutation(v.object({ id: v.string() }), (ctx: Ctx, { id }) => {
      owner(ctx);
      const row = ctx.db.update(deliveries).set({ status: "suppressed", leaseUntil: null, updatedAt: Date.now() })
        .where(and(eq(deliveries.id, id), inArray(deliveries.status, ["queued", "deferred"]))).returning().get();
      if (!row) throw new CommsError("NOT_FOUND", `No pending delivery ${id}.`, "Only queued or deferred deliveries can be cancelled.", 404);
      refreshStatus(ctx.db, [row.messageId]);
      return { id, status: row.status };
    }),
    sendTest: mutation(v.object({ destination: slug, channel: v.picklist(CHANNEL_IDS) }), async (ctx: Ctx, { destination, channel }) => {
      owner(ctx);
      const client = clientByName(ctx, COMMS_CLIENT);
      const at = new Date().toISOString();
      const input = parse(sendSchema, { to: [destination], channels: [channel], urgency: "normal", idempotency_key: `test:${ulid()}`,
        subject: `comms test (${channel})`, text: `Test message from comms via ${channel}, sent ${at}. If you can read this, the channel works.`
          + (channel === "email" ? " Reply to this email to test inbound replies too." : ""),
        // Email tests also exercise the inbound path: a reply lands in the comms client's feed.
        reply_allowed: channel === "email" });
      const result = await enqueue(ctx, client, prepare(input), deps.env());
      wake(ctx);
      return result;
    }),
    updateSettings: mutation(v.object({
      ownerName: v.optional(v.nullable(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)))),
      routing: v.optional(v.object({ high: channelList, normal: channelList, low: channelList })),
      retention: v.optional(v.object({ bodyDays: v.pipe(v.number(), v.integer(), v.minValue(1)), rowDays: v.pipe(v.number(), v.integer(), v.minValue(1)) })),
      quiet: v.optional(v.object({
        enabled: v.boolean(), start: v.pipe(v.string(), v.regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM")),
        end: v.pipe(v.string(), v.regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM")), tz: v.pipe(v.string(), v.check(isValidTimeZone, "unknown IANA time zone")),
      })),
    }), (ctx: Ctx, args) => {
      owner(ctx);
      if (args.retention && args.retention.rowDays < args.retention.bodyDays)
        throw new CommsError("INVALID_ARGS", "Rows cannot be deleted before their bodies are purged.", "Set rowDays ≥ bodyDays.");
      if (args.ownerName === null) ctx.db.delete(settingsTable).where(eq(settingsTable.key, "ownerName")).run();
      else if (args.ownerName !== undefined) writeSetting(ctx.db, "ownerName", args.ownerName);
      if (args.routing) writeSetting(ctx.db, "routing", args.routing);
      if (args.retention) writeSetting(ctx.db, "retention", args.retention);
      if (args.quiet) writeSetting(ctx.db, "quiet", args.quiet);
      return { ownerName: readOwnerName(ctx.db), routing: readRouting(ctx.db), retention: readRetention(ctx.db), quiet: readQuiet(ctx.db) };
    }),
  };
  return { queries, mutations };
}
