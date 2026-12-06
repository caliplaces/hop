ALTER TABLE `expiry_notices` ADD `highlights` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `files` ADD `kept_at` integer;--> statement-breakpoint
CREATE INDEX `files_kept_idx` ON `files` (`owner_id`,`created_at`) WHERE "files"."kept_at" is not null;--> statement-breakpoint
ALTER TABLE `users` ADD `plus_seen_at` integer;