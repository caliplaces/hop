CREATE TABLE `sends` (
	`file_id` text PRIMARY KEY NOT NULL,
	`sender_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`size` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sends_sender_idx` ON `sends` (`sender_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `sends_created_idx` ON `sends` (`created_at`);--> statement-breakpoint
ALTER TABLE `users` ADD `send_suspended_at` integer;