CREATE TABLE `agent_terminal_receipts` (
	`run_id` text PRIMARY KEY NOT NULL,
	`task_id` integer NOT NULL,
	`session_id` integer NOT NULL,
	`request_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`state` text NOT NULL,
	`exit_code` integer,
	`execution_boot` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_terminal_request_idx` ON `agent_terminal_receipts` (`task_id`,`session_id`,`request_id`);--> statement-breakpoint
CREATE INDEX `agent_terminal_recent_idx` ON `agent_terminal_receipts` (`task_id`,`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_terminal_recovery_idx` ON `agent_terminal_receipts` (`task_id`,`state`);--> statement-breakpoint
CREATE INDEX `agent_terminal_age_idx` ON `agent_terminal_receipts` (`created_at`);--> statement-breakpoint
ALTER TABLE `user_terminals` ADD `agent_run_id` text;