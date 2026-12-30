-- Artefacts, terminals and task apps.

-- One row per saved revision. Contents live under the data directory, by digest.
CREATE TABLE artefact (
  seq         INTEGER PRIMARY KEY,          -- order of saving; what list cursors point at
  task_id     INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  id          TEXT NOT NULL,                -- chosen by the author, unique in the task
  revision    INTEGER NOT NULL,             -- 1, 2, 3 … for each id
  session_id  INTEGER REFERENCES session(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  folder      TEXT NOT NULL,                -- JSON: names, outermost first
  entry       INTEGER NOT NULL,             -- open this one first in its folder
  format      TEXT NOT NULL CHECK (format IN ('html', 'markdown', 'text', 'image', 'chart')),
  label       TEXT,                         -- what this revision changed
  parts       TEXT NOT NULL,                -- JSON: [{id, label}]
  files       TEXT NOT NULL,                -- JSON: [{path, digest, bytes}], the document first
  bytes       INTEGER NOT NULL,
  digest      TEXT NOT NULL,                -- of what the author chose, to recognize a repeat
  request_id  TEXT,
  created_at  INTEGER NOT NULL,
  UNIQUE (task_id, id, revision),
  UNIQUE (task_id, request_id)
) STRICT;
CREATE INDEX artefact_recent ON artefact(task_id, seq);

-- Commands agents ran in a visible terminal. The row is written before the
-- program starts, so one that a crash interrupted reads as `lost` and a repeated
-- request finds the first one instead of running twice.
CREATE TABLE terminal_run (
  id          TEXT PRIMARY KEY,
  task_id     INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  session_id  INTEGER REFERENCES session(id) ON DELETE SET NULL,
  request_id  TEXT NOT NULL,
  digest      TEXT NOT NULL,                -- a reused request with other content is refused
  title       TEXT NOT NULL,
  command     TEXT NOT NULL,
  cwd         TEXT NOT NULL,
  state       TEXT NOT NULL
              CHECK (state IN ('asking', 'starting', 'running', 'exited', 'stopped', 'declined', 'failed', 'lost')),
  detail      TEXT,                         -- why it could not start
  exit_code   INTEGER,
  tail        TEXT NOT NULL DEFAULT '',     -- bounded last output
  created_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  UNIQUE (session_id, request_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX terminal_run_task ON terminal_run(task_id, created_at DESC);
CREATE INDEX terminal_run_open ON terminal_run(state) WHERE ended_at IS NULL;

-- Apps that were started for a task, or wait for the person to allow it. One that
-- waits outlives the engine: nothing of it has happened yet.
CREATE TABLE app_run (
  id          TEXT PRIMARY KEY,
  task_id     INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  session_id  INTEGER REFERENCES session(id) ON DELETE SET NULL,
  request_id  TEXT NOT NULL,
  digest      TEXT NOT NULL,                -- a reused request with other content is refused
  launch      TEXT NOT NULL,                -- JSON: what to start, as the person is shown it
  state       TEXT NOT NULL
              CHECK (state IN ('asking', 'starting', 'running', 'exited', 'stopped', 'declined', 'failed', 'lost')),
  problem     TEXT,                         -- what somebody has to do on the machine first
  detail      TEXT,                         -- why it failed
  exit_code   INTEGER,
  tail        TEXT NOT NULL DEFAULT '',     -- the end of what it printed
  tail_from   INTEGER NOT NULL DEFAULT 0,   -- how much it had printed before that
  created_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  UNIQUE (session_id, request_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX app_run_task ON app_run(task_id, created_at DESC);
CREATE INDEX app_run_open ON app_run(state) WHERE ended_at IS NULL;
