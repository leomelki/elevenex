-- Unread asks live independently of the prompt receipt (which expires) and
-- the agent's transcript (which may be compacted). Reading removes only this
-- projection. The original conversation remains available.
CREATE TABLE lead_reply (
  prompt TEXT PRIMARY KEY,
  lead_id INTEGER NOT NULL REFERENCES lead(task_id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  asked TEXT NOT NULL,
  created INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('waiting','replying','answered','stopped')),
  reply TEXT NOT NULL DEFAULT '',
  completed INTEGER,
  truncated INTEGER NOT NULL DEFAULT 0,
  tasks TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tasks))
) STRICT;
CREATE INDEX lead_replies ON lead_reply(lead_id, created DESC);
CREATE INDEX lead_owed ON lead_reply(lead_id, created DESC) WHERE state IN ('answered','stopped');
CREATE INDEX lead_unread ON lead_reply(created, lead_id) WHERE state IN ('answered','stopped');
CREATE INDEX lead_answering ON lead_reply(session_id, state);
CREATE INDEX lead_recent ON lead(json_extract(card,'$.closed') DESC)
  WHERE json_extract(card,'$.closed') IS NOT NULL;
CREATE INDEX lead_review ON lead(task_id DESC) WHERE json_extract(card,'$.review')=1;
-- The turn may not have started when the engine stopped. A paused queue
-- needs attention even in the absence of an unseen completion.
CREATE INDEX lead_stopped ON session(updated_at DESC, task_id)
  WHERE archived_at IS NULL AND (queue_paused=1 OR completed_kind IN ('failed','interrupted'));
CREATE VIEW stopped_lead AS
  SELECT m.lead_id, s.updated_at
  FROM session s JOIN lead_member m ON m.session_id=s.id AND m.task_id=m.lead_id
  WHERE s.archived_at IS NULL AND (s.queue_paused=1 OR s.completed_kind IN ('failed','interrupted'))
    AND ((s.completed_kind IN ('failed','interrupted') AND (s.seen_at IS NULL OR s.seen_at<s.completed_at))
      OR (s.queue_paused=1 AND EXISTS (
        SELECT 1 FROM prompt p WHERE p.session_id=s.id AND p.body IS NOT NULL
          AND p.state IN ('queued','failed','unconfirmed'))));

-- Only prompts actually received by the agent may take that turn's answer.
-- Queued follow-ups, failed delivery, retry and cancellation use the same
-- state transitions as the chat, including during crash recovery.
CREATE TRIGGER lead_delivery AFTER UPDATE OF state ON prompt
WHEN NEW.state != OLD.state AND EXISTS(SELECT 1 FROM lead_reply WHERE prompt=NEW.id)
BEGIN
  DELETE FROM lead_reply WHERE prompt=NEW.id AND NEW.state='cancelled';
  UPDATE lead_reply SET state=CASE NEW.state
      WHEN 'accepted' THEN 'replying'
      WHEN 'failed' THEN 'stopped'
      WHEN 'unconfirmed' THEN 'stopped'
      ELSE 'waiting' END,
    completed=NULL, truncated=0, reply=substr(coalesce(NEW.error,''),1,1000)
  WHERE prompt=NEW.id AND state!='answered';
END;
