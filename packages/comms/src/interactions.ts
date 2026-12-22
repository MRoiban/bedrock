import { and, eq } from "bedrock";
import type { DetachedContext } from "bedrock";
import type { DispatcherDeps } from "./dispatcher";
import { isUlid, ulid } from "./ids";
import { readBody } from "./pages";
import { deliveries, destinationLinks, inbound, messages } from "./schema";
import type { CommsServices } from "./services";

// Keep only the current configured key, so key rotation cannot grow a public-input cache.
let cachedKey: { hex: string; key: Promise<CryptoKey> } | undefined;
async function verified(request: Request, body: Uint8Array<ArrayBuffer>, publicKey: string | undefined, now: number) {
  const signature = request.headers.get("X-Signature-Ed25519"), timestamp = request.headers.get("X-Signature-Timestamp");
  if (!signature || signature.length !== 128 || !/^[a-f0-9]{128}$/i.test(signature) || !timestamp || timestamp.length > 16 || /[^0-9]/.test(timestamp)
    || !publicKey || publicKey.length !== 64 || !/^[a-f0-9]{64}$/i.test(publicKey) || Math.abs(now - Number(timestamp) * 1000) > 15 * 60_000) return false;
  try {
    if (cachedKey?.hex !== publicKey) cachedKey = { hex: publicKey, key: crypto.subtle.importKey("raw", Buffer.from(publicKey, "hex"), { name: "Ed25519" }, false, ["verify"]) };
    const prefix = new TextEncoder().encode(timestamp), signed = new Uint8Array(prefix.length + body.length);
    signed.set(prefix); signed.set(body, prefix.length);
    return await crypto.subtle.verify("Ed25519", await cachedKey.key, Buffer.from(signature, "hex"), signed);
  } catch { return false; }
}
const ephemeral = (content: string) => Response.json({ type: 4, data: { content, flags: 64 } });
const acknowledged = (id: string) => Response.json({ type: 7, data: { components: [{ type: 1, components: [
  { type: 2, style: 2, label: "Acknowledged", custom_id: `ack:${id}`, disabled: true },
] }] } });
export function discordInteractions(deps: DispatcherDeps) {
  return async (request: Request, _server: unknown, ctx: DetachedContext<CommsServices>) => {
    try {
      const body = await readBody(request, 64 * 1024);
      if (body === null) return new Response(null, { status: 413 });
      if (!await verified(request, body, deps.env().DISCORD_PUBLIC_KEY, Date.now())) return new Response(null, { status: 401 });
      let input;
      try { input = JSON.parse(new TextDecoder().decode(body)); } catch { return new Response(null, { status: 400 }); }
      if (input?.type === 1) return Response.json({ type: 1 });
      const customId = input?.data?.custom_id;
      if (input?.type !== 3 || typeof customId !== "string" || customId.length !== 30 || !customId.startsWith("ack:") || !isUlid(customId.slice(4))) return ephemeral("Unsupported action.");
      const id = customId.slice(4), userId = input.user?.id ?? input.member?.user?.id;
      const result = await ctx.write(({ db }) => {
        const delivery = db.select().from(deliveries).where(eq(deliveries.id, id)).get();
        const message = delivery ? db.select().from(messages).where(eq(messages.id, delivery.messageId)).get() : undefined;
        if (!delivery || delivery.channel !== "discord" || !message) return "missing";
        if (typeof userId !== "string" || delivery.target !== userId) return "wrong-user";
        const now = delivery.acknowledgedAt ?? Date.now();
        db.update(deliveries).set({ acknowledgedAt: now }).where(eq(deliveries.id, id)).run();
        const link = db.select().from(destinationLinks).where(and(eq(destinationLinks.channel, "discord"), eq(destinationLinks.externalId, userId))).get();
        db.insert(inbound).values({ id: ulid(), kind: "ack", channel: "discord", fingerprint: `ack:${id}`, clientId: message.clientId,
          messageId: message.id, deliveryId: id, fromAddr: link?.destinationId ?? "unknown", subject: "", text: "", receivedAt: now }).onConflictDoNothing().run();
        return "ack";
      });
      return result === "missing" ? ephemeral("This notification is no longer tracked.") : result === "wrong-user"
        ? ephemeral("Only the recipient can acknowledge this message.") : acknowledged(id);
    } catch { return new Response(null, { status: 500 }); }
  };
}
