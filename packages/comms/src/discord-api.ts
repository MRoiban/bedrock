import type { FetchFn } from "./channels/types";
import type { Env } from "./env";
import { publicUrl } from "./env";

// Shared by the channel (dispatcher), the OAuth callback and the owner's app check.
// Every call here is network I/O: never call these helpers inside a ctx.read/ctx.write slot.
export const DISCORD_API = "https://discord.com/api/v10";
export const DISCORD_AUTHORIZE = "https://discord.com/oauth2/authorize";
export const DISCORD_SECRETS = ["DISCORD_BOT_TOKEN", "DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET", "DISCORD_PUBLIC_KEY"] as const;
export const DISCORD_TIMEOUT_MS = 10_000;
export const USER_AGENT = "DiscordBot (https://github.com/MRoiban/bedrock, 1.0)";

export const discordConfigured = (env: Env) => DISCORD_SECRETS.every(name => !!env[name]);
export const discordRedirectUri = (env: Env) => `${publicUrl(env)}/discord/callback`;
export const discordInteractionsUrl = (env: Env) => `${publicUrl(env)}/discord/interactions`;

/** Bot-authenticated request to the Discord REST API. Callers handle non-2xx responses. */
export function discordBot(fetch: FetchFn, env: Env, path: string, init: RequestInit = {}, signal?: AbortSignal) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bot ${env.DISCORD_BOT_TOKEN}`);
  headers.set("User-Agent", USER_AGENT);
  return fetch(`${DISCORD_API}${path}`, { ...init, headers, signal: signal ?? AbortSignal.timeout(DISCORD_TIMEOUT_MS) });
}
