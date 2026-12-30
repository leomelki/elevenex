-- Projects, repositories, checkouts and tasks. Times are UTC milliseconds.

CREATE TABLE project (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL COLLATE NOCASE UNIQUE,
  instructions  TEXT,
  appearance    TEXT,                       -- JSON: look, hue, emoji, icon
  image         BLOB,                       -- normalized PNG
  archived_at   INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE repo (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id    INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  path          TEXT NOT NULL,
  -- Canonical shared Git directory. Two repo rows with the same one share
  -- branches, locks and the worktree pool.
  common_dir    TEXT NOT NULL,
  base_ref      TEXT,
  created_at    INTEGER NOT NULL,
  UNIQUE (project_id, path)
) STRICT;
CREATE INDEX repo_common_dir ON repo(common_dir);

-- Checkouts the engine created and may reuse. The user's own are never listed.
-- The row is written before the folder is, so a crash leaves nothing unexplained.
CREATE TABLE worktree (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  common_dir    TEXT NOT NULL,
  path          TEXT NOT NULL UNIQUE,
  -- Git is creating the folder. If nobody is, everything in it is debris.
  building      INTEGER NOT NULL DEFAULT 0,
  -- The commit it was left on, without a branch, when its last task released
  -- it. Found on anything else, somebody uses it and it is not free.
  rest_commit   TEXT,
  created_at    INTEGER NOT NULL,
  used_at       INTEGER NOT NULL
) STRICT;
CREATE INDEX worktree_pool ON worktree(common_dir, used_at);

CREATE TABLE task (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id         INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  -- The branch checked out, or claimed until it is. '' without one: a detached
  -- snapshot, or a branch that something else has.
  branch          TEXT NOT NULL,
  stage           TEXT NOT NULL DEFAULT 'active'
                  CHECK (stage IN ('planned', 'active', 'waiting')),
  state           TEXT NOT NULL
                  CHECK (state IN ('preparing', 'ready', 'failed', 'finishing', 'finished')),
  -- Where preparing is or stopped. `releasing`: finishing has recorded the branch
  -- and final commit and is giving the checkout back.
  step            TEXT CHECK (step IN ('queued', 'fetching', 'waiting', 'checkout', 'sessions', 'releasing')),
  setup           TEXT NOT NULL,            -- JSON: what to check out, replayed by retry and reopen
  issue           TEXT,                     -- JSON: why it stopped, or why a finished task kept its checkout
  -- The checkout. With `worktree_id` or `external` set it is this task's, and a
  -- NULL here means it is reserved but not in place yet. Without either it is
  -- where the task was, as history.
  path            TEXT,
  worktree_id     INTEGER REFERENCES worktree(id) ON DELETE SET NULL,
  external        INTEGER NOT NULL DEFAULT 0,
  start_commit    TEXT,
  final_commit    TEXT,
  draft           TEXT NOT NULL DEFAULT '',
  position        REAL NOT NULL,            -- one order for all open tasks; a project shows its part
  request_id      TEXT UNIQUE,              -- creation idempotency
  request_digest  TEXT,                     -- a reused request with other content is refused
  temporary       INTEGER NOT NULL DEFAULT 0,
  created_by      INTEGER,                  -- session that created it; no FK, provenance only
  finish_request  TEXT,                     -- JSON: finish once this session is idle
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  finished_at     INTEGER                   -- unique, so that a page can end at one
) STRICT;
CREATE INDEX task_repo ON task(repo_id);
CREATE INDEX task_open ON task(position, id) WHERE finished_at IS NULL;
CREATE INDEX task_finished ON task(finished_at, repo_id) WHERE finished_at IS NOT NULL;
-- One task per checkout and one open task per branch, enforced by the database.
CREATE UNIQUE INDEX task_checkout ON task(worktree_id) WHERE worktree_id IS NOT NULL;
CREATE UNIQUE INDEX task_external ON task(path) WHERE external = 1;
CREATE UNIQUE INDEX task_branch ON task(repo_id, branch) WHERE finished_at IS NULL AND branch <> '';
CREATE INDEX task_unsettled ON task(id) WHERE state IN ('preparing', 'finishing') OR finish_request IS NOT NULL;

CREATE TABLE setting (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,                -- JSON
  revision    INTEGER NOT NULL DEFAULT 1,   -- optimistic concurrency for editors
  updated_at  INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
