ALTER TABLE `task_artefacts` ADD `version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `task_artefacts` ADD `version_label` text;--> statement-breakpoint
ALTER TABLE `task_artefacts` ADD `bundle` text;--> statement-breakpoint
CREATE INDEX `task_artefact_history_idx` ON `task_artefacts` (`task_id`,`artefact_id`,`revision`);
--> statement-breakpoint
WITH ranked AS (
  SELECT revision, row_number() OVER (PARTITION BY task_id, artefact_id ORDER BY revision) AS ordinal
  FROM task_artefacts
)
UPDATE task_artefacts SET version = ranked.ordinal FROM ranked WHERE ranked.revision = task_artefacts.revision;
