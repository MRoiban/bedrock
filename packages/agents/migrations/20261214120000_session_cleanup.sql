ALTER TABLE sessions ADD COLUMN codex_model text;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN cleanup_at integer;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN retry_at integer;
