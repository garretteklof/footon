CREATE TABLE `sync_state` (
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`dataset` text NOT NULL,
	`last_successful_end` text,
	`last_attempt_at` text NOT NULL,
	`status` text NOT NULL,
	`last_error` text,
	PRIMARY KEY(`user_id`, `provider`, `dataset`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sync_state_user_provider` ON `sync_state` (`user_id`,`provider`);