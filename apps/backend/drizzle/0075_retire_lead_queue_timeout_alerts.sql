-- Lead health belongs in the conversation, outside the decision queue.
UPDATE orchestrator_decisions
SET state = 'withdrawn',
    withdraw_reason = 'Lead status is available in its conversation.',
    version = version + 1
WHERE state = 'open'
  AND kind = 'stuck'
  AND escalated_by = 'elevenex'
  AND pending_action_key = 'health:' || orchestrator_id;
--> statement-breakpoint
-- Clear only the old timeout and user-initiated stop reasons.
UPDATE orchestrators
SET health = 'ok', error = NULL, version = version + 1
WHERE (health = 'stuck' AND error = 'An actionable update has been waiting for ten minutes.')
   OR (health = 'failed' AND error = 'The lead was stopped.');
