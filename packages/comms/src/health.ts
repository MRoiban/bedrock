import { and, desc, eq, gt, notInArray, or, sql } from "bedrock";
import type { FunctionContext } from "bedrock";
import { channelList } from "./channels";
import type { ChannelId } from "./channels/types";
import type { Env } from "./env";
import { deliveries } from "./schema";

export type ChannelHealth = "ok" | "unconfigured" | "failing";
// Recipient-specific or config errors say nothing about whether the provider works.
const NOT_PROVIDER_FAULTS = new Set(["CHANNEL_UNCONFIGURED", "PERMANENT_BOUNCE", "BODY_PURGED", "MESSAGE_MISSING", "ATTACHMENT_MISSING", "QUIET_HOURS",
  "CLIENT_REVOKED", "RELAY_E_SENDER_NOT_VERIFIED", "RELAY_E_SENDER_DOMAIN_NOT_AVAILABLE", "RELAY_INVALID_JSON",
  "CF_10000", "CF_HTTP_400", "CF_HTTP_401", "CF_HTTP_403", "CF_HTTP_404", "CF_10001", "CF_10101", "CF_10102", "CF_10103", "CF_10105", "CF_10200", "CF_10201", "CF_10202", "CF_10203",
  "POKE_HTTP_400", "POKE_HTTP_401", "POKE_HTTP_403", "POKE_HTTP_404", "POKE_HTTP_422", "NTFY_HTTP_400", "NTFY_HTTP_401", "NTFY_HTTP_403", "NTFY_HTTP_404", "NTFY_HTTP_422",
  "DISCORD_50278", "DISCORD_50007", "DISCORD_10013", "DISCORD_50035", "DISCORD_HTTP_401", "DISCORD_40001", "DISCORD_50001", "DISCORD_50013",
  "DISCORD_ATTACHMENTS_TOO_LARGE", "DISCORD_HTTP_400", "DISCORD_HTTP_403", "DISCORD_HTTP_404",
  "RELAY_HTTP_400", "RELAY_HTTP_413", "RELAY_HTTP_422", "RELAY_HTTP_401", "RELAY_HTTP_403", "RELAY_HTTP_404", "RELAY_E_RECIPIENT_NOT_ALLOWED", "RELAY_MESSAGE_TOO_LARGE", "RELAY_E_TOO_MANY_ATTACHMENTS", "RELAY_INVALID_ARGS"]);
const WINDOW_MS = 24 * 3_600_000;

/** A channel is failing when its most recent real attempt in the last day ended in a provider error. */
export function channelHealth(db: FunctionContext["db"], env: Env, now = Date.now()) {
  const result = {} as Record<ChannelId, ChannelHealth>;
  for (const channel of channelList) {
    if (!channel.configured(env)) { result[channel.id] = "unconfigured"; continue; }
    const latest = db.select({ status: deliveries.status, lastError: deliveries.lastError }).from(deliveries)
      .where(and(eq(deliveries.channel, channel.id), gt(deliveries.updatedAt, now - WINDOW_MS),
        gt(sql`coalesce(${deliveries.sentAt}, json_extract(${deliveries.lastError}, '$.at'))`, now - WINDOW_MS),
        or(eq(deliveries.status, "sent"), notInArray(sql<string>`json_extract(${deliveries.lastError}, '$.code')`, [...NOT_PROVIDER_FAULTS]))))
      .orderBy(desc(sql`coalesce(${deliveries.sentAt}, json_extract(${deliveries.lastError}, '$.at'))`), desc(deliveries.updatedAt)).limit(1).get();
    const failing = latest && latest.status !== "sent" && latest.lastError && !NOT_PROVIDER_FAULTS.has(latest.lastError.code);
    result[channel.id] = failing ? "failing" : "ok";
  }
  return result;
}

export function health(db: FunctionContext["db"], env: Env, now = Date.now()) {
  const channels = channelHealth(db, env, now);
  const real = Object.entries(channels).filter(([id]) => id !== "log").map(([, state]) => state);
  const state = real.every(s => s === "ok") ? "ok" : real.some(s => s === "failing") && !real.includes("ok") ? "failing" : "degraded";
  return { service: "comms", state, channels } as const;
}
