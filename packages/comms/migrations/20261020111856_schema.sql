CREATE TABLE `destination_links` (
	`destination_id` text NOT NULL,
	`channel` text NOT NULL,
	`external_id` text NOT NULL,
	`external_name` text,
	`status` text NOT NULL,
	`linked_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_error` text,
	PRIMARY KEY(`destination_id`, `channel`)
);
CREATE UNIQUE INDEX `destination_links_external` ON `destination_links` (`channel`,`external_id`);
CREATE TABLE `invites` (
	`id` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`destination_id` text NOT NULL,
	`channels` text NOT NULL,
	`used` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer
);
CREATE UNIQUE INDEX `invites_code` ON `invites` (`code_hash`);
CREATE INDEX `invites_destination` ON `invites` (`destination_id`);
CREATE TABLE `oauth_states` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`invite_id` text NOT NULL,
	`channel` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer
);
ALTER TABLE `deliveries` ADD `acknowledged_at` integer;
ALTER TABLE `inbound` ADD `kind` text DEFAULT 'reply' NOT NULL;
ALTER TABLE `inbound` ADD `delivery_id` text;
