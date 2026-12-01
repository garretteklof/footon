CREATE TABLE `sync_claims` (
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`owner` text NOT NULL,
	`pid` integer NOT NULL,
	`acquired_at` text NOT NULL,
	PRIMARY KEY(`user_id`, `provider`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sync_jobs` (
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`method` text NOT NULL,
	`kind` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`cadence_seconds` integer,
	`next_due_at` text NOT NULL,
	`last_attempt_at` text,
	`last_success_at` text,
	`last_outcome` text,
	`last_error` text,
	`history_start` text,
	`history_end` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`user_id`, `provider`, `method`, `kind`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sync_jobs_due` ON `sync_jobs` (`enabled`,`next_due_at`);--> statement-breakpoint
CREATE INDEX `sync_jobs_user_provider` ON `sync_jobs` (`user_id`,`provider`);