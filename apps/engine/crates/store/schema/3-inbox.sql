-- Outcomes outlive individual sessions. A role is a relationship with a generation,
-- never a grant inherited from a session's saved preferences.
CREATE TABLE inbox_outcome (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES project(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  owner_id INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'worker' CHECK (role IN ('main','lead','worker')),
  parent_id INTEGER REFERENCES inbox_outcome(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  brief TEXT NOT NULL DEFAULT '',
  headline TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','stopped','recovery','ready','accepted')),
  generation INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  paused_by INTEGER,
  resume_turn INTEGER NOT NULL DEFAULT 0,
  result_id INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX inbox_project ON inbox_outcome(project_id, id);
CREATE UNIQUE INDEX inbox_lead ON inbox_outcome(project_id) WHERE role='lead' AND state<>'stopped';
CREATE UNIQUE INDEX inbox_writer ON inbox_outcome(task_id) WHERE role<>'main' AND state<>'stopped';
CREATE INDEX inbox_attention ON inbox_outcome(state,id);
CREATE INDEX inbox_children ON inbox_outcome(parent_id);
CREATE INDEX inbox_host ON inbox_outcome(task_id);

CREATE TABLE inbox_member (
  session_id INTEGER PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
  outcome_id INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 1,
  role TEXT NOT NULL CHECK (role IN ('main','lead','worker')),
  active INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE UNIQUE INDEX inbox_holder ON inbox_member(outcome_id) WHERE active=1;

-- Events are the source, including the original commitments. A reference never
-- changes the authority of the author. The evidence text is an agent report.
CREATE TABLE inbox_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outcome_id INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  -- The immutable project key keeps a source search independent of unrelated projects.
  project_id INTEGER,
  kind TEXT NOT NULL,
  author_id INTEGER,
  revision INTEGER NOT NULL,
  at INTEGER NOT NULL,
  text TEXT NOT NULL,
  subject TEXT,
  source_id INTEGER,
  evidence TEXT,
  gaps TEXT,
  candidate TEXT,
  base_commit TEXT,
  stale INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX inbox_history ON inbox_event(outcome_id, id);
CREATE INDEX inbox_knowledge ON inbox_event(outcome_id,kind,id);
CREATE INDEX inbox_sources ON inbox_event(project_id,id);
CREATE INDEX inbox_findings ON inbox_event(project_id,subject,id) WHERE kind='finding' AND stale=0;
CREATE TABLE inbox_decision (
  event_id INTEGER PRIMARY KEY REFERENCES inbox_event(id) ON DELETE CASCADE,
  outcome_id INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  choices TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  affected TEXT NOT NULL,
  answer_id INTEGER,
  superseded INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE UNIQUE INDEX inbox_question ON inbox_decision(outcome_id,question) WHERE answer_id IS NULL AND superseded=0;

-- A fact can have several inputs. Store the observed versions to invalidate only
-- consumers when a requirement or a shared candidate changes.
CREATE TABLE inbox_dependency (
  event_id INTEGER NOT NULL REFERENCES inbox_event(id) ON DELETE CASCADE,
  input_id INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  source_id INTEGER NOT NULL,
  PRIMARY KEY(event_id,input_id,source_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX inbox_consumers ON inbox_dependency(input_id,event_id);

CREATE TABLE inbox_operation (
  actor INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  outcome_id INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  receipt TEXT NOT NULL,
  PRIMARY KEY(actor,request_id)
) STRICT, WITHOUT ROWID;

-- Dispatch is an outbox, not a second transcript. A waiting entry and its source
-- event commit together. Once claimed it is never automatically sent again.
CREATE TABLE inbox_delivery (
  id TEXT PRIMARY KEY,
  outcome_id INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  event_id INTEGER REFERENCES inbox_event(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL DEFAULT 'user',
  state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting','sending','accepted','done','cancelled','uncertain','failed')),
  created_at INTEGER NOT NULL DEFAULT 0,
  handoff TEXT
) STRICT;
CREATE INDEX inbox_pending ON inbox_delivery(state,created_at);
CREATE INDEX inbox_work ON inbox_delivery(outcome_id,state);
CREATE UNIQUE INDEX inbox_turn ON inbox_delivery(session_id) WHERE state IN ('sending','accepted');
CREATE TABLE inbox_watch (
  watcher INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  target INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  after_event INTEGER NOT NULL,
  deadline INTEGER,
  PRIMARY KEY(watcher,target)
) STRICT, WITHOUT ROWID;
CREATE INDEX inbox_watched ON inbox_watch(target);
CREATE INDEX inbox_deadlines ON inbox_watch(deadline) WHERE deadline IS NOT NULL;
CREATE TABLE inbox_question_link (
  event_id INTEGER PRIMARY KEY REFERENCES inbox_event(id) ON DELETE CASCADE,
  sender INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  recipient INTEGER NOT NULL REFERENCES inbox_outcome(id) ON DELETE CASCADE,
  reply INTEGER
) STRICT;
CREATE INDEX inbox_unanswered ON inbox_question_link(recipient,sender) WHERE reply IS NULL;
