import { and, asc, eq, inArray, isNull, lt, lte, min, or, sql } from "bedrock";
import type { ServiceContext } from "bedrock";
import { getChannel, unconfiguredHint } from "./channels";
import type { Classification, DeliveryInput, FetchFn } from "./channels/types";
import type { Env } from "./env";
import { refreshStatus } from "./messages";
import { deferForQuiet, type QuietHours } from "./quiet";
import { readQuiet } from "./settings";
import { attachments as attachmentBucket } from "./storage";
import { clients, deliveries, destinationLinks, messageFiles, messages, type Delivery, type LinkChannel, type StoredError } from "./schema";

export interface DispatcherDeps { fetch: FetchFn; env: () => Env; now?: () => number; random?: () => number }

export const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000];
export const MAX_ATTEMPTS = 7;
const LEASE_MS = 60_000;
const SEND_TIMEOUT_MS = 15_000;
const BATCH = 10;
const MAX_SLEEP_MS = 30_000;
const PENDING = ["queued", "deferred"] as const;

type Outcome = { kind: "sent"; providerRef?: string } | { kind: "suppressed"; code: "CLIENT_REVOKED"; message: string } | (Classification & { aborted?: boolean });

/** Delay before attempt n+1 after n failed attempts, with up to 20% jitter so retries spread out. */
export function backoff(attempts: number, random = Math.random) {
  return Math.round(BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]! * (1 + random() * 0.2));
}

/**
 * The only place provider calls happen. Each pass: claim due deliveries under a lease
 * (one write slot), load bodies (one read slot), send with no slot held, record each
 * result (one short write slot each). Leases make the brief two-process overlap during
 * a release swap safe; delivery is at-least-once.
 */
export function startDispatcher(ctx: ServiceContext, deps: DispatcherDeps) {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  let woken = false;
  let wakeUp: (() => void) | undefined;
  const wake = () => { woken = true; wakeUp?.(); };

  function sleep(ms: number) {
    if (woken || ctx.signal.aborted) { woken = false; return Promise.resolve(); }
    return new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); ctx.signal.removeEventListener("abort", done); wakeUp = undefined; woken = false; resolve(); };
      const timer = setTimeout(done, ms);
      wakeUp = done;
      ctx.signal.addEventListener("abort", done, { once: true });
    });
  }

  /** Crash recovery: a `sending` row whose lease ran out was abandoned mid-send. */
  const recover = () => ctx.write(({ db }) => {
    const stale = db.update(deliveries).set({ status: "queued", leaseUntil: null, updatedAt: now() })
      .where(and(eq(deliveries.status, "sending"), lt(deliveries.leaseUntil, now()))).returning({ id: deliveries.id }).all();
    if (stale.length) ctx.log(`Requeued ${stale.length} deliveries abandoned mid-send.`);
  });

  const claim = () => ctx.write(({ db }) => {
    const at = now();
    const due = db.select().from(deliveries).where(or(
      and(inArray(deliveries.status, PENDING), lte(deliveries.nextAttemptAt, at), or(isNull(deliveries.leaseUntil), lt(deliveries.leaseUntil, at))),
      and(eq(deliveries.status, "sending"), lt(deliveries.leaseUntil, at)),
    )).orderBy(asc(deliveries.nextAttemptAt)).limit(BATCH).all();
    if (!due.length) return [];
    // Emails for one message go out one after another, so the lease must cover all of them.
    const emailsPerMessage = new Map<string, number>();
    for (const row of due) if (row.channel === "email") emailsPerMessage.set(row.messageId, (emailsPerMessage.get(row.messageId) ?? 0) + 1);
    const lease = at + LEASE_MS + SEND_TIMEOUT_MS * Math.max(0, ...emailsPerMessage.values());
    return db.update(deliveries).set({ status: "sending", leaseUntil: lease, attempts: sql`${deliveries.attempts} + 1`, updatedAt: at })
      .where(inArray(deliveries.id, due.map(row => row.id))).returning().all();
  });

  async function load(batch: Delivery[]) {
    const messageIds = [...new Set(batch.map(row => row.messageId))];
    const loaded = await ctx.read(async ({ db, storage }) => {
      const rows = db.select().from(messages).where(inArray(messages.id, messageIds)).all();
      const owners = db.select().from(clients).where(inArray(clients.id, [...new Set(rows.map(row => row.clientId))])).all();
      const files = db.select().from(messageFiles).where(inArray(messageFiles.messageId, messageIds)).all();
      const blobs = await Promise.all(files.map(async file => ({ file, blob: await storage.get(attachmentBucket, file.fileId).catch(() => null) })));
      return { rows, owners, blobs, quiet: readQuiet(db) };
    });
    // Base64 encoding is CPU work on already-local files; it stays outside the slot.
    const encoded = await Promise.all(loaded.blobs.map(async ({ file, blob }) => ({ file, content: blob ? Buffer.from(await blob.arrayBuffer()).toString("base64") : null })));
    return { messages: new Map(loaded.rows.map(row => [row.id, row])), clients: new Map(loaded.owners.map(row => [row.id, row])), files: encoded, quiet: loaded.quiet as QuietHours };
  }

  async function deliver(delivery: Delivery, data: Awaited<ReturnType<typeof load>>): Promise<Outcome> {
    const message = data.messages.get(delivery.messageId);
    const client = message && data.clients.get(message.clientId);
    if (!message || !client) return { kind: "permanent", code: "MESSAGE_MISSING", message: "The message row no longer exists." };
    // Re-read immediately before each provider call: a batch can outlive revocation.
    const active = await ctx.read(({ db }) => {
      const live = db.select({ revokedAt: clients.revokedAt }).from(clients).where(eq(clients.id, client.id)).get();
      const current = db.select({ status: deliveries.status }).from(deliveries).where(eq(deliveries.id, delivery.id)).get();
      return live && live.revokedAt === null && current?.status === "sending";
    });
    if (!active) return { kind: "suppressed", code: "CLIENT_REVOKED", message: "The client or delivery is no longer active." };
    const until = deferForQuiet(delivery.channel, message.urgency, now(), data.quiet);
    if (until) return { kind: "defer", until, code: "QUIET_HOURS", message: "Held until quiet hours end." };
    if (message.bodyPurgedAt) return { kind: "permanent", code: "BODY_PURGED", message: "The message body was purged by retention before it could be sent." };
    const files = data.files.filter(entry => entry.file.messageId === message.id);
    if (files.some(entry => entry.content === null)) return { kind: "permanent", code: "ATTACHMENT_MISSING", message: "An attachment file is missing from storage." };
    const env = deps.env();
    const channel = getChannel(delivery.channel);
    if (!channel?.configured(env)) return { kind: "permanent", code: "CHANNEL_UNCONFIGURED", message: `The ${delivery.channel} channel has no credentials.` };
    const input: DeliveryInput = {
      env, fetch: deps.fetch, target: delivery.target,
      delivery: { id: delivery.id, attempt: delivery.attempts },
      client: { name: client.name, displayName: client.displayName, senderLocalPart: client.senderLocalPart },
      message: { id: message.id, subject: message.subject, text: message.text, html: message.html, urgency: message.urgency, untrusted: message.untrusted, replyAllowed: message.replyAllowed },
      attachments: files.map(({ file, content }) => ({ filename: file.filename, mime: file.mime, disposition: file.disposition, contentId: file.contentId, content: content! })),
    };
    try {
      const result = await channel.send(input, AbortSignal.any([AbortSignal.timeout(SEND_TIMEOUT_MS), ctx.signal]));
      return { kind: "sent", ...result };
    } catch (error) {
      return { ...channel.classify(error), aborted: ctx.signal.aborted };
    }
  }

  const record = (delivery: Delivery, outcome: Outcome) => ctx.write(({ db }) => {
    const at = now();
    // Only the lease holder may record: if our lease expired and someone re-claimed, their result wins.
    const mine = and(eq(deliveries.id, delivery.id), eq(deliveries.status, "sending"), eq(deliveries.attempts, delivery.attempts));
    const gone = "recipientGone" in outcome && outcome.recipientGone && !outcome.aborted;
    const linkMatch = and(eq(destinationLinks.channel, delivery.channel as LinkChannel), eq(destinationLinks.externalId, delivery.target));
    const link = gone ? db.select().from(destinationLinks).where(linkMatch).get() : undefined;
    const reconnectHint = link ? `Ask ${link.destinationId} to reconnect: run bun run admin destination invite ${link.destinationId} --channels discord and send them the new link.` : undefined;
    const error = (o: Classification): StoredError => ({ code: o.code, message: o.message.slice(0, 1000), at,
      ...(reconnectHint ? { hint: reconnectHint } : o.code === "CHANNEL_UNCONFIGURED" ? { hint: unconfiguredHint(delivery.channel) } : o.hint ? { hint: o.hint } : {}) });
    let update: Partial<Delivery>;
    if (outcome.kind === "sent") update = { status: "sent", sentAt: at, providerRef: outcome.providerRef ?? null, lastError: null };
    else if (outcome.kind === "suppressed") update = { status: "suppressed", lastError: { code: outcome.code, message: outcome.message, at } };
    // Shutdown interrupted the send: hand it back untouched rather than burning an attempt.
    else if (outcome.aborted) update = { status: "queued", attempts: delivery.attempts - 1, nextAttemptAt: at };
    // Quiet hours are policy, not a failure: no error is recorded for them.
    else if (outcome.kind === "defer") update = { status: "deferred", attempts: delivery.attempts - 1, nextAttemptAt: outcome.until ?? at + BACKOFF_MS[0]!,
      lastError: outcome.code === "QUIET_HOURS" ? delivery.lastError : error(outcome) };
    else if (outcome.kind === "retry" && delivery.attempts < MAX_ATTEMPTS) update = { status: "queued", nextAttemptAt: at + backoff(delivery.attempts, random), lastError: error(outcome) };
    else update = { status: "failed", lastError: error(outcome) };
    const changed = db.update(deliveries).set({ ...update, leaseUntil: null, updatedAt: at }).where(mine).returning({ id: deliveries.id }).all();
    if (changed.length) {
      if (gone && link) db.update(destinationLinks).set({ status: "disconnected", updatedAt: at, lastError: update.lastError })
        .where(and(linkMatch, eq(destinationLinks.status, "active"))).run();
      refreshStatus(db, [delivery.messageId]);
    }
    // Ids and outcomes only: bodies and addresses stay out of the logs.
    ctx.log(`delivery ${delivery.id} ${delivery.channel} attempt ${delivery.attempts}: ${update.status}${outcome.kind === "sent" ? "" : ` (${outcome.code})`}`);
  });

  async function pass(batch: Delivery[]) {
    const data = await load(batch);
    const byMessage = Map.groupBy(batch, row => row.messageId);
    await Promise.all([...byMessage.values()].map(async rows => {
      const emails = rows.filter(row => row.channel === "email");
      await Promise.all([
        ...rows.filter(row => row.channel !== "email").map(async row => record(row, await deliver(row, data))),
        (async () => { for (const row of emails) await record(row, await deliver(row, data)); })(),
      ]);
    }));
  }

  async function nextDelay() {
    const next = await ctx.read(({ db }) => db.select({ at: min(deliveries.nextAttemptAt) }).from(deliveries).where(inArray(deliveries.status, PENDING)).get()?.at ?? null);
    const lease = await ctx.read(({ db }) => db.select({ at: min(deliveries.leaseUntil) }).from(deliveries).where(eq(deliveries.status, "sending")).get()?.at ?? null);
    const soonest = Math.min(next ?? Infinity, lease ?? Infinity);
    // Floor of 50 ms: a row another process holds must not turn this into a busy loop.
    return Math.max(50, Math.min(MAX_SLEEP_MS, soonest - now()));
  }

  const running = (async () => {
    await recover();
    while (!ctx.signal.aborted) {
      try {
        const batch = await claim();
        if (batch.length) { await pass(batch); continue; }
        await sleep(await nextDelay());
      } catch (error) {
        if (ctx.signal.aborted) break;
        ctx.log("Dispatcher pass failed:", error instanceof Error ? error.message : String(error));
        await sleep(5_000);
      }
    }
  })();

  return { wake, stop: () => { wake(); return running; } };
}
