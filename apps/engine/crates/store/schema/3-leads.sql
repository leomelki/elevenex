-- A lead and each of its workers own an ordinary task and one conversation.
-- Only this bounded working set is read for a page. Older revisions stay in the journal.
CREATE TABLE lead (
  task_id INTEGER PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  plan TEXT NOT NULL CHECK(json_valid(plan)),
  -- Read projection and queue order, rebuilt in the same transaction as the plan.
  card TEXT NOT NULL CHECK(json_valid(card)),
  priority INTEGER NOT NULL,
  asked_at INTEGER NOT NULL
) STRICT;
CREATE INDEX lead_pending ON lead(priority DESC, asked_at, task_id) WHERE priority>0;

CREATE TABLE lead_member (
  task_id INTEGER PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
  lead_id INTEGER NOT NULL REFERENCES lead(task_id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL UNIQUE REFERENCES session(id) ON DELETE CASCADE,
  held INTEGER NOT NULL
) STRICT;
CREATE INDEX lead_team ON lead_member(lead_id);

-- A claim survives a dropped connection. An unfinished effect is never run again.
CREATE TABLE lead_action (
  request TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  revision INTEGER NOT NULL,
  at INTEGER NOT NULL,
  result TEXT,
  problem TEXT,
  plan TEXT
) STRICT;
CREATE UNIQUE INDEX lead_one_change ON lead_action(task_id)
  WHERE result IS NULL AND problem IS NULL;
CREATE INDEX lead_history ON lead_action(task_id,revision DESC) WHERE plan IS NOT NULL;
CREATE INDEX lead_latest ON lead_action(task_id,at DESC);
