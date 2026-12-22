import type { Env } from "../env";
import { discordChannel } from "./discord";
import { emailChannel } from "./email";
import { logChannel } from "./log";
import { ntfyChannel } from "./ntfy";
import { pokeChannel } from "./poke";
import type { Channel, ChannelId } from "./types";

// Static registry: adding a channel means adding a file and one line here.
export const channels: Record<ChannelId, Channel> = { email: emailChannel, poke: pokeChannel, ntfy: ntfyChannel, discord: discordChannel, log: logChannel };
export const channelList = Object.values(channels) as Channel[];
export const getChannel = (id: ChannelId): Channel | undefined => channels[id];
export const isConfigured = (id: ChannelId, env: Env) => channels[id]?.configured(env) ?? false;
export const unconfiguredHint = (id: ChannelId) =>
  `Set ${id === "email" ? "CF_ACCOUNT_ID and CF_EMAIL_TOKEN, or COMMS_MAIL_RELAY_URL and COMMS_MAIL_RELAY_TOKEN" : channels[id].secrets.join(" and ")} with \`bedrock secrets set comms <NAME> --restart\`.`;
export type { Channel, ChannelId } from "./types";
