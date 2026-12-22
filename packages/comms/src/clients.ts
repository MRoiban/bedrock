import { eq } from "bedrock";
import type { DetachedContext, FunctionContext } from "bedrock";
import type { ChannelId } from "./channels/types";
import { ulid } from "./ids";
import { clients } from "./schema";
import { DEFAULT_CHANNELS } from "./seed";

interface NewClient { name: string; displayName: string; senderLocalPart?: string | undefined; allowExternalRecipients?: boolean | undefined;
  allowedChannels?: ChannelId[] | undefined; ratePerHour?: number | undefined; ratePerDay?: number | undefined }

export function newClient(input: NewClient, tokenId: string): typeof clients.$inferInsert {
  const now = Date.now();
  return { id: ulid(now), name: input.name, displayName: input.displayName, tokenId,
    senderLocalPart: input.senderLocalPart ?? input.name, allowExternalRecipients: input.allowExternalRecipients ?? false,
    allowedChannels: input.allowedChannels ?? [...DEFAULT_CHANNELS],
    ratePerHour: input.ratePerHour ?? 60, ratePerDay: input.ratePerDay ?? 500, createdAt: now };
}

const displayName = (name: string) => name.split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");

/**
 * `bedrock connect <pebble> comms` is the registration: the daemon vouches for the caller's name, so its
 * first call creates the client. A client registered by hand under that name keeps its id, limits and history,
 * and its earlier token stops working.
 */
export async function admitCaller(ctx: Pick<DetachedContext, "token" | "read" | "write">) {
  const { token } = ctx;
  if (!token?.caller) return;
  const name = token.caller;
  const find = ({ db }: Pick<FunctionContext, "db">) => db.select().from(clients).where(eq(clients.name, name)).get();
  const known = await ctx.read(find);
  if (known && (known.revokedAt || known.tokenId === token.id)) return;
  await ctx.write(fctx => {
    const client = find(fctx);
    if (!client) fctx.db.insert(clients).values(newClient({ name, displayName: displayName(name) }, token.id)).run();
    else if (!client.revokedAt) fctx.db.update(clients).set({ tokenId: token.id }).where(eq(clients.id, client.id)).run();
  });
}
