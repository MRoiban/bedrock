import { and, desc, eq, gt, isNull } from "bedrock";
import type { FunctionContext } from "bedrock";
import { CommsError } from "./errors";
import { publicUrl, type Env } from "./env";
import { ulid } from "./ids";
import { destinations, invites, oauthStates, type Invite, type LinkChannel } from "./schema";

type Db = FunctionContext["db"];
export const DAY = 86_400_000;
export const INVITE_LIFETIME = { default: 7 * DAY, min: 10 * 60_000, max: 30 * DAY };
export const OAUTH_LIFETIME = 10 * 60_000;
export const validCode = (code: string) => code.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(code);
export const randomCode = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
export const hashCode = (code: string) => new Bun.CryptoHasher("sha256").update(code).digest("hex");

export interface InviteView {
  id: string; destinationId: string; channels: LinkChannel[]; createdAt: number; expiresAt: number;
  revokedAt: number | null; used: Invite["used"]; state: "active" | "used" | "expired" | "revoked";
}
export function inviteView(row: Invite, now = Date.now()): InviteView {
  const { id, destinationId, channels, createdAt, expiresAt, revokedAt, used } = row;
  const state = revokedAt !== null ? "revoked" : channels.every(channel => used[channel] !== undefined) ? "used" : expiresAt <= now ? "expired" : "active";
  return { id, destinationId, channels, createdAt, expiresAt, revokedAt, used, state };
}
export const validInvite = (invite: Invite | undefined, channel: LinkChannel, now = Date.now()): invite is Invite =>
  !!invite && invite.revokedAt === null && invite.expiresAt > now && invite.channels.includes(channel) && invite.used[channel] === undefined;
export function findInvite(db: Db, code: string): Invite | undefined {
  if (!validCode(code)) return undefined;
  return db.select().from(invites).where(eq(invites.codeHash, hashCode(code))).get();
}
export function slugLabel(label: string) {
  return label.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "") || "person";
}
/** Choose collisions inside the same write slot that inserts the destination. */
export function availableSlug(db: Db, label: string) {
  const base = slugLabel(label);
  let id = base, suffix = 1;
  while (db.select({ id: destinations.id }).from(destinations).where(eq(destinations.id, id)).get()) {
    const tail = `-${++suffix}`;
    id = `${base.slice(0, 32 - tail.length).replace(/-+$/, "")}${tail}`;
  }
  return id;
}
export interface CreateInviteArgs { destination?: string; label?: string; channels?: LinkChannel[]; expiresInMs?: number }
export function createInvite(db: Db, args: CreateInviteArgs, env: Env, now = Date.now()) {
  if (!args.destination && !args.label)
    throw new CommsError("INVALID_ARGS", "An invite needs a destination or label.", "Choose a destination or enter the person's name.");
  const id = args.destination ?? availableSlug(db, args.label!);
  const existing = db.select().from(destinations).where(eq(destinations.id, id)).get();
  if (!existing) db.insert(destinations).values({ id, label: args.label ?? id, createdAt: now }).run();
  else if (args.label !== undefined) db.update(destinations).set({ label: args.label }).where(eq(destinations.id, id)).run();
  const code = randomCode();
  const row = db.insert(invites).values({ id: ulid(now), codeHash: hashCode(code), destinationId: id,
    channels: args.channels ?? ["discord"], used: {}, createdAt: now, expiresAt: now + (args.expiresInMs ?? INVITE_LIFETIME.default) }).returning().get()!;
  return { invite: inviteView(row, now), url: `${publicUrl(env)}/join/${code}`, destinationCreated: !existing };
}
export const listInvites = (db: Db, destination?: string, now = Date.now()) => db.select().from(invites)
  .where(destination ? eq(invites.destinationId, destination) : undefined).orderBy(desc(invites.createdAt), desc(invites.id)).all().map(row => inviteView(row, now));
export function revokeInvite(db: Db, id: string, now = Date.now()) {
  const row = db.select().from(invites).where(eq(invites.id, id)).get();
  if (!row) throw new CommsError("NOT_FOUND", "That invite could not be found.", "Choose an invite from the destination's invite list.", 404);
  db.update(invites).set({ revokedAt: row.revokedAt ?? now }).where(eq(invites.id, id)).run();
  return { id, revoked: true as const };
}
export function startState(db: Db, code: string, now = Date.now()) {
  const invite = findInvite(db, code);
  if (!validInvite(invite, "discord", now)) return undefined;
  const state = randomCode();
  db.insert(oauthStates).values({ stateHash: hashCode(state), inviteId: invite.id, channel: "discord", createdAt: now, expiresAt: now + OAUTH_LIFETIME }).run();
  return state;
}
export function claimState(db: Db, state: string, now = Date.now()) {
  if (!validCode(state)) return undefined;
  return db.update(oauthStates).set({ usedAt: now }).where(and(eq(oauthStates.stateHash, hashCode(state)),
    isNull(oauthStates.usedAt), gt(oauthStates.expiresAt, now))).returning().get();
}
