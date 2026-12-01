CREATE TABLE `activity_details` (
	`activity_id` text PRIMARY KEY NOT NULL,
	`laps_json` text NOT NULL,
	`zones_json` text NOT NULL,
	`weather_json` text,
	`enriched_at` text NOT NULL,
	FOREIGN KEY (`activity_id`) REFERENCES `completed_activities`(`id`) ON UPDATE no action ON DELETE cascade
);
