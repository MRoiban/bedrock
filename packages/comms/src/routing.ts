import { isConfigured, unconfiguredHint } from "./channels";
import type { ChannelId } from "./channels/types";
import type { Env } from "./env";
import { isDev } from "./env";
import { CommsError } from "./errors";
import type { Client, Destination, LinkChannel, StoredError, Urgency } from "./schema";
import type { RoutingPolicy } from "./settings";

export interface PlannedDelivery { channel: ChannelId; target: string; error?: StoredError }
export interface RoutePlan { deliveries: PlannedDelivery[]; emailTargets: string[]; allEmailVerified: boolean }

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export const isEmailAddress = (value: string) => EMAIL.test(value);

function supported(destination: Destination, links?: Map<LinkChannel, string>): ChannelId[] {
  return [
    ...(destination.email ? ["email" as const] : []),
    ...(destination.poke ? ["poke" as const] : []),
    ...(destination.ntfy ? ["ntfy" as const] : []),
    ...(links?.has("discord") ? ["discord" as const] : []),
    "log",
  ];
}
/** Linked channels target the external account; ntfy never targets its secret topic. */
function target(channel: ChannelId, destination: Destination, links?: Map<LinkChannel, string>) {
  if (channel === "email") return destination.email!;
  if (channel === "discord") return links!.get("discord")!;
  if (channel === "log") return destination.id;
  return channel;
}

/**
 * Decides which (channel, target) pairs a message becomes. Pure: callers load the
 * client, destinations and policy inside one read/write slot and pass them in.
 * `log` is always allowed: it only prints, and tests rely on it for every client.
 */
export function planRoutes(input: {
  to: string[]; channels: ChannelId[] | null; urgency: Urgency; client: Client;
  destinations: Map<string, Destination>; links: Map<string, Map<LinkChannel, string>>; policy: RoutingPolicy; env: Env; now: number;
}): RoutePlan {
  const requested = input.channels ?? input.policy[input.urgency] ?? [];
  const allowed = new Set<ChannelId>([...input.client.allowedChannels, "log"]);
  const planned = new Map<string, PlannedDelivery>();
  const emailTargets = new Set<string>();
  let allEmailVerified = true;
  const add = (channel: ChannelId, to: string) => {
    if (!isConfigured(channel, input.env)) {
      // Dev without secrets prints instead of failing so everything stays testable offline.
      if (isDev(input.env)) planned.set(`log ${channel}:${to}`, { channel: "log", target: `${channel}:${to}` });
      else planned.set(`${channel} ${to}`, { channel, target: to, error: {
        code: "CHANNEL_UNCONFIGURED", message: `The ${channel} channel has no credentials.`, hint: unconfiguredHint(channel), at: input.now } });
      return;
    }
    planned.set(`${channel} ${to}`, { channel, target: to });
  };

  for (const recipient of input.to) {
    const destination = input.destinations.get(recipient);
    if (destination) {
      const links = input.links.get(recipient);
      const available = supported(destination, links).filter(channel => allowed.has(channel));
      const chosen = requested.filter(channel => available.includes(channel));
      if (!chosen.length) throw new CommsError("NO_ROUTE", `No channel can reach "${recipient}" for this message.`,
        `Requested ${requested.join(", ") || "nothing"}; "${recipient}" is reachable via ${available.join(", ")} for this client. Pass one of those in "channels" or change the routing policy.`, 400);
      for (const channel of chosen) {
        const to = target(channel, destination, links);
        if (channel === "email") { emailTargets.add(to.toLowerCase()); allEmailVerified &&= destination.emailVerifiedInCf; }
        add(channel, to);
      }
      continue;
    }
    if (!isEmailAddress(recipient)) throw new CommsError("UNKNOWN_DESTINATION", `"${recipient}" is neither a registered destination nor an email address.`,
      `Use a destination id from GET /api/v1/destinations (${[...input.destinations.keys()].join(", ") || "none registered"}).`, 400);
    if (!input.client.allowExternalRecipients) throw new CommsError("RECIPIENT_NOT_ALLOWED", `This client may not email external address ${recipient}.`,
      `Ask the owner to run bun run admin client update ${input.client.name} --external. Arbitrary recipients also need the REST transport (Cloudflare Workers Paid).`, 403);
    const chosen = requested.filter(channel => (channel === "email" || channel === "log") && allowed.has(channel));
    if (!chosen.length) throw new CommsError("NO_ROUTE", `External address ${recipient} can only be reached by email.`,
      `Add "email" to "channels" (requested: ${requested.join(", ") || "nothing"}).`, 400);
    for (const channel of chosen) {
      if (channel === "email") { emailTargets.add(recipient.toLowerCase()); allEmailVerified = false; }
      add(channel, recipient);
    }
  }
  return { deliveries: [...planned.values()], emailTargets: [...emailTargets], allEmailVerified: allEmailVerified && emailTargets.size > 0 };
}
