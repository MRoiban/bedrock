CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`caller` text NOT NULL,
	`provider` text NOT NULL,
	`profile` text NOT NULL,
	`model` text,
	`outcome` text NOT NULL,
	`wait_ms` integer NOT NULL,
	`run_ms` integer NOT NULL,
	`created_at` integer NOT NULL
);
CREATE INDEX `runs_created_at` ON `runs` (`created_at`);
