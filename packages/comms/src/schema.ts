import { sqliteTable, text, integer, index, uniqueIndex, primaryKey } from "bedrock";
import type { ChannelId } from "./channels/types";

// Public IDs are ULIDs. The inbound feed uses a database-allocated sequence so
// concurrent processes cannot insert behind an already consumed cursor.
// Timestamps are epoch milliseconds; JSON lives in text columns.

export type Urgency = "low" | "normal" | "high";
export type DeliveryStatus = "queued" | "sending" | "sent" | "deferred" | "failed" | "suppressed";
export type MessageStatus = "queued" | "partial" | "sent" | "failed";
export interface StoredError { code: string; message: string; hint?: string; at: number }
/** Channels whose destination address is an external account linked through an invite (Telegram can join later). */
export type LinkChannel = Extract<ChannelId, "discord">;
export const LINK_CHANNELS = ["discord"] as const satisfies readonly LinkChannel[];
export type LinkStatus = "active" | "disconnected";

export const clients = sqliteTable("clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  displayName: text("display_name").notNull(),
  // Null only for the built-in "comms" client, which never authenticates with a token.
  tokenId: text("token_id"),
  senderLocalPart: text("sender_local_part").notNull(),
  allowExternalRecipients: integer("allow_external_recipients", { mode: "boolean" }).notNull().default(false),
  allowedChannels: text("allowed_channels", { mode: "json" }).$type<ChannelId[]>().notNull(),
  ratePerHour: integer("rate_per_hour").notNull().default(60),
  ratePerDay: integer("rate_per_day").notNull().default(500),
  createdAt: integer("created_at").notNull(),
  revokedAt: integer("revoked_at"),
}, table => [uniqueIndex("clients_name").on(table.name), index("clients_token").on(table.tokenId)]);

export const destinations = sqliteTable("destinations", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  email: text("email"),
  // Set by hand once the address is verified under Email Routing → Destination Addresses.
  emailVerifiedInCf: integer("email_verified_in_cf", { mode: "boolean" }).notNull().default(false),
  poke: integer("poke", { mode: "boolean" }).notNull().default(false),
  ntfy: integer("ntfy", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at").notNull(),
});

export const messages = sqliteTable("messages", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  payloadHash: text("payload_hash").notNull(),
  to: text("to", { mode: "json" }).$type<string[]>().notNull(),
  subject: text("subject").notNull(),
  text: text("text").notNull(),
  html: text("html"),
  urgency: text("urgency").$type<Urgency>().notNull(),
  channelsRequested: text("channels_requested", { mode: "json" }).$type<ChannelId[] | null>(),
  untrusted: integer("untrusted", { mode: "boolean" }).notNull().default(false),
  replyAllowed: integer("reply_allowed", { mode: "boolean" }).notNull().default(false),
  metadata: text("metadata", { mode: "json" }).$type<Record<string, unknown> | null>(),
  // Derived from deliveries, stored so lists can filter and sort without aggregating.
  status: text("status").$type<MessageStatus>().notNull().default("queued"),
  createdAt: integer("created_at").notNull(),
  bodyPurgedAt: integer("body_purged_at"),
}, table => [
  uniqueIndex("messages_idempotency").on(table.clientId, table.idempotencyKey),
  index("messages_client_created").on(table.clientId, table.createdAt),
  index("messages_created").on(table.createdAt),
]);

export const messageFiles = sqliteTable("message_files", {
  messageId: text("message_id").notNull(),
  fileId: text("file_id").notNull(),
  filename: text("filename").notNull(),
  mime: text("mime").notNull(),
  disposition: text("disposition").$type<"attachment" | "inline">().notNull().default("attachment"),
  contentId: text("content_id"),
}, table => [primaryKey({ columns: [table.messageId, table.fileId] })]);

export const deliveries = sqliteTable("deliveries", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull(),
  channel: text("channel").$type<ChannelId>().notNull(),
  target: text("target").notNull(),
  status: text("status").$type<DeliveryStatus>().notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: integer("next_attempt_at").notNull(),
  leaseUntil: integer("lease_until"),
  providerRef: text("provider_ref"),
  lastError: text("last_error", { mode: "json" }).$type<StoredError | null>(),
  sentAt: integer("sent_at"),
  // Set once when the recipient presses the Acknowledge button (Discord today).
  acknowledgedAt: integer("acknowledged_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, table => [
  index("deliveries_message").on(table.messageId),
  index("deliveries_due").on(table.status, table.nextAttemptAt),
  index("deliveries_channel_updated").on(table.channel, table.updatedAt),
]);

// The pull feed. kind "reply" rows are inbound emails; kind "ack" rows record an Acknowledge
// press (channel "discord", fromAddr = destination id, subject/text empty, fingerprint "ack:<deliveryId>").
export const inbound = sqliteTable("inbound", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  id: text("id").notNull(),
  kind: text("kind").$type<"reply" | "ack">().notNull().default("reply"),
  fingerprint: text("fingerprint"),
  clientId: text("client_id"),
  messageId: text("message_id"),
  deliveryId: text("delivery_id"),
  channel: text("channel").$type<"email" | "discord">().notNull(),
  fromAddr: text("from_addr").notNull(),
  subject: text("subject").notNull(),
  text: text("text").notNull(),
  rawFileId: text("raw_file_id"),
  receivedAt: integer("received_at").notNull(),
  consumedCursor: text("consumed_cursor"),
}, table => [uniqueIndex("inbound_id").on(table.id), uniqueIndex("inbound_fingerprint").on(table.fingerprint),
  index("inbound_client_sequence").on(table.clientId, table.sequence)]);

/** One external account per (destination, channel); one destination per external account. */
export const destinationLinks = sqliteTable("destination_links", {
  destinationId: text("destination_id").notNull(),
  channel: text("channel").$type<LinkChannel>().notNull(),
  // Discord: the user id (a snowflake, not a secret). It is the delivery target.
  externalId: text("external_id").notNull(),
  // Display only (Discord global_name or username), for the owner's dashboard.
  externalName: text("external_name"),
  status: text("status").$type<LinkStatus>().notNull(),
  linkedAt: integer("linked_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  lastError: text("last_error", { mode: "json" }).$type<StoredError | null>(),
}, table => [primaryKey({ columns: [table.destinationId, table.channel] }), uniqueIndex("destination_links_external").on(table.channel, table.externalId)]);

/** Join links. Only the sha-256 of the random code is stored; the raw code exists only in the URL given to the owner. */
export const invites = sqliteTable("invites", {
  id: text("id").primaryKey(),
  codeHash: text("code_hash").notNull(),
  destinationId: text("destination_id").notNull(),
  channels: text("channels", { mode: "json" }).$type<LinkChannel[]>().notNull(),
  // Per-channel "used at" marker: an invite connects each listed channel once.
  used: text("used", { mode: "json" }).$type<Partial<Record<LinkChannel, number>>>().notNull(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  revokedAt: integer("revoked_at"),
}, table => [uniqueIndex("invites_code").on(table.codeHash), index("invites_destination").on(table.destinationId)]);

/** Single-use OAuth `state` values (stored hashed), bound to one invite and channel, valid 10 minutes. */
export const oauthStates = sqliteTable("oauth_states", {
  stateHash: text("state_hash").primaryKey(),
  inviteId: text("invite_id").notNull(),
  channel: text("channel").$type<LinkChannel>().notNull(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  usedAt: integer("used_at"),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).notNull(),
});

export const schema = { clients, destinations, messages, messageFiles, deliveries, inbound, destinationLinks, invites, oauthStates, settings };
export type Client = typeof clients.$inferSelect;
export type Destination = typeof destinations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Delivery = typeof deliveries.$inferSelect;
export type DestinationLink = typeof destinationLinks.$inferSelect;
export type Invite = typeof invites.$inferSelect;
