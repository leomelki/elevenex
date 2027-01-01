-- A person's first message, held until its workspace can take it. The row is
-- written with its task. It stays as the receipt when the message is gone, so
-- that a repeated request finds what the first one made.
CREATE TABLE start (
  request     TEXT PRIMARY KEY,
  digest      TEXT NOT NULL,                -- a reused request with other content is refused
  task_id     INTEGER NOT NULL UNIQUE REFERENCES task(id) ON DELETE CASCADE,
  session_id  INTEGER,                      -- NULL until the conversation exists; provenance only
  -- `sent`: the conversation has the message. `dropped`: its task was closed first.
  state       TEXT NOT NULL CHECK (state IN ('waiting', 'failed', 'sent', 'dropped')),
  text        TEXT NOT NULL,                -- as it was typed; '' once it is over
  files       TEXT NOT NULL CHECK (json_valid(files)),
  agent       TEXT NOT NULL CHECK (json_valid(agent)),
  -- Exactly the request that is being made for it, and in which try. Written before
  -- it is made, so that a restart repeats the same request and not a similar one.
  handover    TEXT,
  attempt     INTEGER NOT NULL DEFAULT 1,
  message     TEXT,                         -- why it failed, in words for the person
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX start_held ON start(task_id) WHERE state IN ('waiting', 'failed');
