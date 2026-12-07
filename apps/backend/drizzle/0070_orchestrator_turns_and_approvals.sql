CREATE TABLE `orchestrator_git_jobs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key` text NOT NULL,
	`fingerprint` text NOT NULL,
	`orchestrator_id` integer NOT NULL,
	`task_id` integer NOT NULL,
	`ownership_version` integer NOT NULL,
	`decision_id` integer,
	`action` text NOT NULL,
	`target` text NOT NULL,
	`state` text NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`decision_id`) REFERENCES `orchestrator_decisions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_git_jobs_key_unique` ON `orchestrator_git_jobs` (`key`);--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_git_jobs_decision_id_unique` ON `orchestrator_git_jobs` (`decision_id`);--> statement-breakpoint
CREATE INDEX `orchestrator_git_job_state_idx` ON `orchestrator_git_jobs` (`state`,`id`);--> statement-breakpoint
CREATE TABLE `orchestrator_turns` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL,
	`prompt_id` text NOT NULL,
	`cards` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_turn_prompt_idx` ON `orchestrator_turns` (`session_id`,`prompt_id`);--> statement-breakpoint
CREATE INDEX `orchestrator_latest_turn_idx` ON `orchestrator_turns` (`session_id`,`id`);--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `wake_id` text;--> statement-breakpoint
CREATE INDEX `notice_wake_idx` ON `session_completion_notices` (`wake_id`);--> statement-breakpoint
ALTER TABLE `app_settings` ADD `leads_max_running_agents` integer DEFAULT 12 NOT NULL;--> statement-breakpoint
ALTER TABLE `orchestrator_briefs` ADD `draft` text;--> statement-breakpoint
CREATE INDEX `orchestrator_pending_brief_idx` ON `orchestrator_briefs` (`id`) WHERE "orchestrator_briefs"."draft" is not null;--> statement-breakpoint
ALTER TABLE `orchestrator_decisions` ADD `approval_action` text;--> statement-breakpoint
ALTER TABLE `orchestrator_decisions` ADD `source_delivery` text;--> statement-breakpoint
ALTER TABLE `orchestrator_decisions` ADD `source_owner_version` integer;--> statement-breakpoint
CREATE INDEX `orchestrator_source_delivery_idx` ON `orchestrator_decisions` (`source_delivery`,`id`);--> statement-breakpoint
ALTER TABLE `orchestrator_plan_entries` ADD `pr` text;--> statement-breakpoint
ALTER TABLE `orchestrators` ADD `thinking` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `orchestrators` ADD `cost_micros` integer;--> statement-breakpoint
ALTER TABLE `orchestrators` ADD `billed_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE session_completion_notices SET kind = 'failed' WHERE orchestrator_id IS NULL AND outcome = 'failed';--> statement-breakpoint
CREATE TRIGGER orchestrator_release_before_delete BEFORE DELETE ON orchestrators
BEGIN
  UPDATE workspaces SET owner_orchestrator_id = NULL, ownership_version = ownership_version + 1
    WHERE owner_orchestrator_id = OLD.id;
END;