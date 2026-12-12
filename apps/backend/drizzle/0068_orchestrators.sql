CREATE TABLE `orchestrator_briefs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`orchestrator_id` integer NOT NULL,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`evidence` text NOT NULL,
	`excerpt` text,
	`source` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `orchestrator_brief_owner_idx` ON `orchestrator_briefs` (`orchestrator_id`,`id`);--> statement-breakpoint
CREATE TABLE `orchestrator_decisions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`orchestrator_id` integer NOT NULL,
	`entry_id` integer,
	`source_session_id` integer,
	`pending_action_key` text,
	`kind` text NOT NULL,
	`question` text NOT NULL,
	`options` text NOT NULL,
	`brief_id` integer,
	`plan_batch` text,
	`state` text DEFAULT 'open' NOT NULL,
	`withdraw_reason` text,
	`answer` text,
	`answer_request_id` text,
	`escalated_by` text DEFAULT 'lead' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`answered_at` text,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `orchestrator_plan_entries`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`brief_id`) REFERENCES `orchestrator_briefs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_decisions_answer_request_id_unique` ON `orchestrator_decisions` (`answer_request_id`);--> statement-breakpoint
CREATE INDEX `orchestrator_decision_queue_idx` ON `orchestrator_decisions` (`state`,`id`);--> statement-breakpoint
CREATE INDEX `orchestrator_decision_owner_idx` ON `orchestrator_decisions` (`orchestrator_id`,`state`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_pending_key_idx` ON `orchestrator_decisions` (`pending_action_key`) WHERE "orchestrator_decisions"."state" in ('drafting','open');--> statement-breakpoint
CREATE TABLE `orchestrator_launches` (
	`key` text PRIMARY KEY NOT NULL,
	`fingerprint` text NOT NULL,
	`kind` text NOT NULL,
	`orchestrator_id` integer,
	`entry_id` integer,
	`repo_id` integer NOT NULL,
	`task_id` integer,
	`session_id` integer,
	`setup` text NOT NULL,
	`prompt` text NOT NULL,
	`state` text DEFAULT 'preparing' NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `orchestrator_plan_entries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `orchestrator_launch_state_idx` ON `orchestrator_launches` (`state`);--> statement-breakpoint
CREATE INDEX `orchestrator_launch_entry_idx` ON `orchestrator_launches` (`entry_id`);--> statement-breakpoint
CREATE TABLE `orchestrator_plan_entries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`orchestrator_id` integer NOT NULL,
	`entry_key` text NOT NULL,
	`position` integer NOT NULL,
	`title` text NOT NULL,
	`brief` text NOT NULL,
	`done_when` text NOT NULL,
	`report_spec` text NOT NULL,
	`scope` text NOT NULL,
	`after` text NOT NULL,
	`base` text NOT NULL,
	`origin` text DEFAULT 'planned' NOT NULL,
	`task_id` integer,
	`agent_session_id` integer,
	`stage` text DEFAULT 'planned' NOT NULL,
	`queue_reason` text,
	`approved` integer DEFAULT false NOT NULL,
	`start_request_id` text,
	`last_report` text,
	`last_activity_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`agent_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_plan_entries_start_request_id_unique` ON `orchestrator_plan_entries` (`start_request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_entry_key_idx` ON `orchestrator_plan_entries` (`orchestrator_id`,`entry_key`);--> statement-breakpoint
CREATE INDEX `orchestrator_entry_order_idx` ON `orchestrator_plan_entries` (`orchestrator_id`,`position`);--> statement-breakpoint
CREATE INDEX `orchestrator_entry_task_idx` ON `orchestrator_plan_entries` (`task_id`,`stage`);--> statement-breakpoint
CREATE INDEX `orchestrator_entry_stage_idx` ON `orchestrator_plan_entries` (`stage`,`orchestrator_id`);--> statement-breakpoint
CREATE TABLE `orchestrator_receipts` (
	`key` text PRIMARY KEY NOT NULL,
	`fingerprint` text NOT NULL,
	`result` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `orchestrator_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`orchestrator_id` integer NOT NULL,
	`text` text NOT NULL,
	`scope` text NOT NULL,
	`from_decision_id` integer,
	`created_at` text NOT NULL,
	`revoked_at` text,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`from_decision_id`) REFERENCES `orchestrator_decisions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_rules_from_decision_id_unique` ON `orchestrator_rules` (`from_decision_id`);--> statement-breakpoint
CREATE INDEX `orchestrator_rule_owner_idx` ON `orchestrator_rules` (`orchestrator_id`,`revoked_at`);--> statement-breakpoint
CREATE TABLE `orchestrators` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`repo_id` integer NOT NULL,
	`checkout_workspace_id` integer,
	`session_id` integer,
	`request_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`title` text NOT NULL,
	`goal` text NOT NULL,
	`autonomy` text NOT NULL,
	`task_preset` text NOT NULL,
	`lead_agent` text NOT NULL,
	`task_limit` integer DEFAULT 6 NOT NULL,
	`quiet_budget_sec` integer DEFAULT 600 NOT NULL,
	`long_command_budget_sec` integer DEFAULT 2700 NOT NULL,
	`budget_cents` integer,
	`checkout_ref` text,
	`checkout_commit` text,
	`checkout_refreshed_at` text,
	`state` text DEFAULT 'active' NOT NULL,
	`health` text DEFAULT 'ok' NOT NULL,
	`error` text,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`closed_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`checkout_workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrators_checkout_workspace_id_unique` ON `orchestrators` (`checkout_workspace_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrators_session_id_unique` ON `orchestrators` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrators_request_id_unique` ON `orchestrators` (`request_id`);--> statement-breakpoint
CREATE INDEX `orchestrator_project_page_idx` ON `orchestrators` (`project_id`,`state`,`id`);--> statement-breakpoint
CREATE INDEX `orchestrator_state_idx` ON `orchestrators` (`state`,`id`);--> statement-breakpoint
ALTER TABLE `workspaces` ADD `role` text DEFAULT 'task' NOT NULL;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `owner_orchestrator_id` integer;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `ownership_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `workspaces_orchestrator_idx` ON `workspaces` (`owner_orchestrator_id`);--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `orchestrator_id` integer;--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `entry_id` integer;--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `ownership_version` integer;--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `kind` text DEFAULT 'completed' NOT NULL;--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `event_key` text;--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `payload` text;--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `created_at` text;--> statement-breakpoint
ALTER TABLE `session_completion_notices` ADD `processed_at` text;--> statement-breakpoint
CREATE UNIQUE INDEX `notice_event_key_idx` ON `session_completion_notices` (`event_key`);--> statement-breakpoint
CREATE INDEX `notice_orchestrator_state_idx` ON `session_completion_notices` (`orchestrator_id`,`state`,`id`);