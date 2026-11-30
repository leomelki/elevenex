CREATE TABLE `orchestrator_questions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL,
	`request_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`question` text NOT NULL,
	`options` text NOT NULL,
	`recommendation` text,
	`source` text,
	`artefact_revision` integer NOT NULL,
	`answer` text,
	`delivery_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artefact_revision`) REFERENCES `task_artefacts`(`revision`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrator_question_request_idx` ON `orchestrator_questions` (`session_id`,`request_id`);--> statement-breakpoint
CREATE INDEX `orchestrator_question_inbox_idx` ON `orchestrator_questions` (`session_id`,`answer`,`id`);--> statement-breakpoint
CREATE INDEX `workspaces_creator_idx` ON `workspaces` (`task_created_by_session_id`,`id`);--> statement-breakpoint
CREATE INDEX `sessions_orchestrator_idx` ON `sessions` (`repo_id`,`id`) WHERE surface = 'orchestrator';