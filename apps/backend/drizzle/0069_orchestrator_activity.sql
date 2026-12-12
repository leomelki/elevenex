CREATE TABLE `orchestrator_activity` (
	`session_id` integer PRIMARY KEY NOT NULL,
	`orchestrator_id` integer NOT NULL,
	`entry_id` integer NOT NULL,
	`ownership_version` integer NOT NULL,
	`pending_key` text,
	`pending_since` text,
	`last_report_at` text,
	`turn_report` text,
	`quiet_since_ms` integer,
	`long_command` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `orchestrator_plan_entries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `orchestrator_activity_entry_idx` ON `orchestrator_activity` (`entry_id`);--> statement-breakpoint
CREATE INDEX `orchestrator_activity_pending_idx` ON `orchestrator_activity` (`pending_since`);--> statement-breakpoint
CREATE TABLE `orchestrator_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key` text NOT NULL,
	`fingerprint` text NOT NULL,
	`orchestrator_id` integer NOT NULL,
	`task_id` integer NOT NULL,
	`session_id` integer NOT NULL,
	`ownership_version` integer NOT NULL,
	`text` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_messages_key_unique` ON `orchestrator_messages` (`key`);--> statement-breakpoint
CREATE INDEX `orchestrator_message_queue_idx` ON `orchestrator_messages` (`session_id`,`state`,`id`);--> statement-breakpoint
CREATE INDEX `orchestrator_message_task_idx` ON `orchestrator_messages` (`task_id`,`state`);