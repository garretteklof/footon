CREATE TABLE `sync_attempts` (
	`id` integer PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`dataset` text NOT NULL,
	`start_date` text NOT NULL,
	`end_date` text NOT NULL,
	`attempted_at` text NOT NULL,
	`status` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sync_attempts_user_dataset_range` ON `sync_attempts` (`user_id`,`provider`,`dataset`,`start_date`,`end_date`);--> statement-breakpoint
CREATE UNIQUE INDEX `identities_garmin_user` ON `identities` (`user_id`) WHERE "identities"."platform" = 'garmin';