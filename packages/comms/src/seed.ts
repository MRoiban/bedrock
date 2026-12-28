import { eq } from "bedrock";
import type { ServiceContext } from "bedrock";
import type { Env } from "./env";
import { ulid } from "./ids";
import { COMMS_CLIENT } from "./messages";
import { clients, destinations } from "./schema";

export const DEFAULT_CHANNELS = ["email", "poke", "ntfy", "discord"] as const;

/**
 * First start: the built-in "comms" client (used by sendTest and the owner's browser)
 * and the "me" destination from the first creator's email. Idempotent, so it runs on
 * every start, including both processes of a release swap.
 */
export const seed = (ctx: Pick<ServiceContext, "write">, env: Env) => ctx.write(({ db }) => {
  const now = Date.now();
  const builtIn = db.select().from(clients).where(eq(clients.name, COMMS_CLIENT)).get();
  // The owner's own client may use every channel, including ones added after first start.
  if (builtIn && DEFAULT_CHANNELS.some(channel => !builtIn.allowedChannels.includes(channel)))
    db.update(clients).set({ allowedChannels: [...new Set([...builtIn.allowedChannels, ...DEFAULT_CHANNELS])] }).where(eq(clients.id, builtIn.id)).run();
  if (!builtIn)
    db.insert(clients).values({ id: ulid(now), name: COMMS_CLIENT, displayName: "Comms", tokenId: null, senderLocalPart: COMMS_CLIENT,
      allowedChannels: [...DEFAULT_CHANNELS], ratePerHour: 120, ratePerDay: 1000, createdAt: now }).onConflictDoNothing().run();
  if (!db.select().from(destinations).where(eq(destinations.id, "me")).get()) {
    let creators: unknown = [];
    try { creators = JSON.parse(env.BEDROCK_CREATORS ?? "[]"); } catch {}
    const email = Array.isArray(creators) && typeof creators[0] === "string" ? creators[0] : null;
    db.insert(destinations).values({ id: "me", label: "Me", email, emailVerifiedInCf: false, poke: true, ntfy: false, createdAt: now }).onConflictDoNothing().run();
  }
});
