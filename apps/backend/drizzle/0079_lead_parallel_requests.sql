CREATE TABLE `lead_parallel_requests` (
	`message_id` integer PRIMARY KEY NOT NULL,
	`lead_id` integer NOT NULL,
	`root_id` integer NOT NULL,
	`host_session_id` integer NOT NULL,
	`session_id` integer,
	`result_id` integer,
	`state` text NOT NULL,
	`phase` text DEFAULT 'initial' NOT NULL,
	`reason` text,
	`token` text,
	`prompt_id` text,
	`native_thread_id` text,
	`entry_id` integer,
	`decision_id` integer,
	`task_id` integer,
	`worker_id` integer,
	`owner_version` integer,
	`event_id` integer,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `lead_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`lead_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`root_id`) REFERENCES `lead_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`result_id`) REFERENCES `lead_messages`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lead_parallel_active_root_idx` ON `lead_parallel_requests` (`lead_id`,`root_id`) WHERE "lead_parallel_requests"."state" in ('starting','working','syncing');--> statement-breakpoint
CREATE INDEX `lead_parallel_capacity_idx` ON `lead_parallel_requests` (`state`,`phase`,`lead_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lead_parallel_session_idx` ON `lead_parallel_requests` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lead_parallel_result_idx` ON `lead_parallel_requests` (`result_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lead_parallel_entry_idx` ON `lead_parallel_requests` (`entry_id`);--> statement-breakpoint
CREATE INDEX `lead_parallel_pending_idx` ON `lead_parallel_requests` (`lead_id`,`state`,`message_id`);--> statement-breakpoint
CREATE INDEX `lead_parallel_thread_idx` ON `lead_parallel_requests` (`lead_id`,`root_id`,`message_id`);