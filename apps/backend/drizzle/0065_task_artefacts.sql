CREATE TABLE `task_artefacts` (
	`revision` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`task_id` integer NOT NULL,
	`artefact_id` text NOT NULL,
	`current` integer NOT NULL,
	`session_id` integer,
	`title` text NOT NULL,
	`folder` text NOT NULL,
	`entry` integer NOT NULL,
	`format` text NOT NULL,
	`parts` text NOT NULL,
	`published_at` text NOT NULL,
	`bytes` integer NOT NULL,
	`content` text NOT NULL,
	`fingerprint` text NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `task_artefact_current_id_idx` ON `task_artefacts` (`task_id`,`artefact_id`) WHERE "task_artefacts"."current" = 1;--> statement-breakpoint
CREATE INDEX `task_artefact_catalogue_idx` ON `task_artefacts` (`task_id`,`current`,`revision`);--> statement-breakpoint
CREATE INDEX `task_artefact_session_idx` ON `task_artefacts` (`session_id`);