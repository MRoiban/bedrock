PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_inbound` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`fingerprint` text,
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
INSERT INTO `__new_inbound`("sequence", "id", "fingerprint", "client_id", "message_id", "channel", "from_addr", "subject", "text", "raw_file_id", "received_at", "consumed_cursor") SELECT NULL, "id", NULL, "client_id", "message_id", "channel", "from_addr", "subject", "text", "raw_file_id", "received_at", "consumed_cursor" FROM `inbound` ORDER BY "id";--> statement-breakpoint
DROP TABLE `inbound`;--> statement-breakpoint
ALTER TABLE `__new_inbound` RENAME TO `inbound`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_id` ON `inbound` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_fingerprint` ON `inbound` (`fingerprint`);--> statement-breakpoint
CREATE INDEX `inbound_client_sequence` ON `inbound` (`client_id`,`sequence`);