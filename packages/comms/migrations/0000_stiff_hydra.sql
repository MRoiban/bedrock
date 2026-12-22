CREATE TABLE `clients` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`display_name` text NOT NULL,
	`token_id` text,
	`sender_local_part` text NOT NULL,
	`allow_external_recipients` integer DEFAULT false NOT NULL,
	`allowed_channels` text NOT NULL,
	`rate_per_hour` integer DEFAULT 60 NOT NULL,
	`rate_per_day` integer DEFAULT 500 NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `clients_name` ON `clients` (`name`);--> statement-breakpoint
CREATE INDEX `clients_token` ON `clients` (`token_id`);--> statement-breakpoint
CREATE TABLE `destinations` (
	`id` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`email` text,
	`email_verified_in_cf` integer DEFAULT false NOT NULL,
	`poke` integer DEFAULT false NOT NULL,
	`ntfy` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`payload_hash` text NOT NULL,
	`to` text NOT NULL,
	`subject` text NOT NULL,
	`text` text NOT NULL,
	`html` text,
	`urgency` text NOT NULL,
	`channels_requested` text,
	`untrusted` integer DEFAULT false NOT NULL,
	`reply_allowed` integer DEFAULT false NOT NULL,
	`metadata` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`created_at` integer NOT NULL,
	`body_purged_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_idempotency` ON `messages` (`client_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `messages_client_created` ON `messages` (`client_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `messages_created` ON `messages` (`created_at`);--> statement-breakpoint
CREATE TABLE `message_files` (
	`message_id` text NOT NULL,
	`file_id` text NOT NULL,
	`filename` text NOT NULL,
	`mime` text NOT NULL,
	`disposition` text DEFAULT 'attachment' NOT NULL,
	`content_id` text,
	PRIMARY KEY(`message_id`, `file_id`)
);
--> statement-breakpoint
CREATE TABLE `deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`channel` text NOT NULL,
	`target` text NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`lease_until` integer,
	`provider_ref` text,
	`last_error` text,
	`sent_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `deliveries_message` ON `deliveries` (`message_id`);--> statement-breakpoint
CREATE INDEX `deliveries_due` ON `deliveries` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `deliveries_channel_updated` ON `deliveries` (`channel`,`updated_at`);--> statement-breakpoint
CREATE TABLE `inbound` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text,
	`message_id` text,
	`channel` text NOT NULL,
	`from_addr` text NOT NULL,
	`subject` text NOT NULL,
	`text` text NOT NULL,
	`raw_file_id` text,
	`received_at` integer NOT NULL,
	`consumed_cursor` text
);
--> statement-breakpoint
CREATE INDEX `inbound_client` ON `inbound` (`client_id`,`id`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
