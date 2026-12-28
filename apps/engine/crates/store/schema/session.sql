-- Conversations. Transcripts stay in each agent's own files.

CREATE TABLE session (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id         INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  name            TEXT,
  named_by        TEXT NOT NULL DEFAULT 'auto' CHECK (named_by IN ('auto', 'person', 'agent')),
  -- Sidebar nesting. Independent of who delegated the work.
  parent_id       INTEGER REFERENCES session(id) ON DELETE SET NULL,
  nest_order      INTEGER NOT NULL DEFAULT 0,
  delegated_by    INTEGER REFERENCES session(id) ON DELETE SET NULL,

  harness         TEXT NOT NULL,
  -- The agent's own conversation id. Agents name a conversation when they start,
  -- so it may be set before anything was said.
  native_id       TEXT,
  native_state    TEXT,                     -- JSON owned by the adapter
  cwd             TEXT,                     -- directory the saved history belongs to
  selection       TEXT NOT NULL DEFAULT '{}', -- JSON: model, effort, fast
  permission_mode TEXT,
  plan            INTEGER NOT NULL DEFAULT 0,
  settings_revision INTEGER NOT NULL DEFAULT 0, -- of the settings above

  -- When the agent first took a prompt. From then on the harness is fixed and
  -- the conversation can be archived but not deleted.
  started_at      INTEGER,
  -- Nothing starts by itself until a person sends or resumes.
  queue_paused    INTEGER NOT NULL DEFAULT 0,
  -- Set while a turn runs, so a crash is visible at the next start.
  running_since   INTEGER,
  completed_at    INTEGER,
  completed_kind  TEXT CHECK (completed_kind IN ('done', 'failed', 'interrupted')),
  seen_at         INTEGER,                  -- last completion the user has seen

  archived_at     INTEGER,
  archived_by     TEXT CHECK (archived_by IN ('person', 'agent', 'task')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
) STRICT;
CREATE INDEX session_task ON session(task_id, id);
-- An open conversation never has an archived parent, so these are the roots.
CREATE INDEX session_roots ON session(task_id, id) WHERE archived_at IS NULL AND parent_id IS NULL;
CREATE INDEX session_archived ON session(task_id, archived_at DESC, id DESC) WHERE archived_at IS NOT NULL;
CREATE INDEX session_children ON session(parent_id, nest_order, id) WHERE parent_id IS NOT NULL;
CREATE INDEX session_delegates ON session(delegated_by, id) WHERE delegated_by IS NOT NULL;
CREATE INDEX session_unseen ON session(task_id, id)
  WHERE archived_at IS NULL AND completed_at IS NOT NULL AND (seen_at IS NULL OR seen_at < completed_at);
CREATE INDEX session_running ON session(id) WHERE running_since IS NOT NULL;

-- Bearer tokens for the MCP connection of a conversation's agent. Only the
-- SHA-256 is stored; the token lives in the agent's process configuration.
CREATE TABLE agent_token (
  digest      TEXT PRIMARY KEY,
  session_id  INTEGER NOT NULL UNIQUE REFERENCES session(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- Every prompt accepted for a conversation, from any source. The row is written
-- before the agent sees the prompt and settled after, so a crash in between
-- reads as `unconfirmed` rather than as lost or sent twice.
CREATE TABLE prompt (
  id            TEXT PRIMARY KEY,           -- client delivery id or our own UUID
  session_id    INTEGER NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,           -- order within the queue
  state         TEXT NOT NULL
                CHECK (state IN ('queued', 'pending', 'accepted', 'failed', 'unconfirmed', 'cancelled')),
  digest        TEXT NOT NULL,              -- a reused id with other content is refused
  -- JSON. Present while the prompt can still be sent or shown as undelivered;
  -- cleared once the agent has it or a person discards it.
  body          TEXT,
  error         TEXT,                       -- why it failed or is unconfirmed
  origin        TEXT NOT NULL CHECK (origin IN ('person', 'agent', 'engine')),
  from_session  INTEGER,
  item_id       TEXT,                       -- transcript item it became
  created_at    INTEGER NOT NULL,
  settled_at    INTEGER
) STRICT, WITHOUT ROWID;
CREATE INDEX prompt_open ON prompt(session_id, position) WHERE body IS NOT NULL;
CREATE INDEX prompt_settled ON prompt(settled_at) WHERE settled_at IS NOT NULL;

-- Work one conversation handed to another, and the result owed back.
CREATE TABLE delegation (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  child_id      INTEGER NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  caller_id     INTEGER REFERENCES session(id) ON DELETE SET NULL,
  request_id    TEXT NOT NULL,
  digest        TEXT NOT NULL,
  prompt_id     TEXT,
  assignment    TEXT NOT NULL DEFAULT '',   -- bounded excerpt for display
  notify        INTEGER NOT NULL,           -- wake the caller when it settles
  state         TEXT NOT NULL
                CHECK (state IN ('starting', 'running', 'waiting', 'done', 'failed', 'cancelled')),
  result        TEXT,                       -- bounded final reply
  result_item   TEXT,
  ask_id        TEXT,                       -- decision the child is blocked on
  ask_told      TEXT,                       -- last decision the caller was told of
  created_at    INTEGER NOT NULL,
  settled_at    INTEGER,
  reported_at   INTEGER,                    -- the caller has received the outcome
  reported_in   TEXT,                       -- prompt that carried it, if one did
  UNIQUE (caller_id, request_id)
) STRICT;
CREATE INDEX delegation_child ON delegation(child_id, id);
CREATE INDEX delegation_owed ON delegation(caller_id, id) WHERE reported_at IS NULL;

-- What a turn changed in its checkout. Everything needed to show it is here:
-- the repository may be gone, or have collected the versions, when it is read.
CREATE TABLE turn_change (
  id          INTEGER PRIMARY KEY,
  session_id  INTEGER NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  turn_id     TEXT NOT NULL,                -- the prompt, or an id made up for a turn the agent began
  item_id     TEXT,                         -- transcript item the turn began with
  -- JSON: the checkout before the turn. Set while it runs, so a row that has it
  -- when the engine starts belongs to a turn that was cut off.
  before      TEXT,
  at          INTEGER NOT NULL,             -- when it began, then when it ended
  shared      INTEGER NOT NULL DEFAULT 0,   -- another conversation worked there meanwhile
  notice      TEXT,                         -- what a person has to know to read it right
  -- Compressed JSON list of files with where their patches are. Empty when
  -- nothing changed, NULL when that is not known.
  files       BLOB,
  patches     BLOB,                         -- each compressed on its own
  UNIQUE (session_id, turn_id)
) STRICT;
CREATE INDEX turn_change_item ON turn_change(session_id, item_id) WHERE item_id IS NOT NULL;
CREATE INDEX turn_change_open ON turn_change(id) WHERE before IS NOT NULL;
