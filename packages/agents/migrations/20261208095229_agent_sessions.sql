CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`caller` text NOT NULL,
	`workspace` text NOT NULL,
	`parent` text,
	`last_used_at` integer NOT NULL
);
CREATE INDEX `sessions_last_used_at` ON `sessions` (`last_used_at`);
CREATE INDEX `sessions_parent` ON `sessions` (`parent`);
