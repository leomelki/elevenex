ALTER TABLE `orchestrators` ADD `goal_completed_at` text;
--> statement-breakpoint
-- Use saved finish_goal receipts to distinguish walkthroughs from ordinary briefs.
WITH completions AS (
  SELECT brief.orchestrator_id, min(brief.created_at) AS completed_at
  FROM orchestrator_receipts AS receipt
  JOIN orchestrator_briefs AS brief ON brief.id = json_extract(receipt.result, '$.briefId')
  WHERE receipt.key GLOB 'finish:*'
    AND receipt.key LIKE 'finish:' || brief.orchestrator_id || ':%'
  GROUP BY brief.orchestrator_id
)
UPDATE orchestrators
SET goal_completed_at = completions.completed_at,
    version = orchestrators.version + 1
FROM completions
WHERE orchestrators.id = completions.orchestrator_id;
