# Elevenex engine

The engine is the process that runs on every machine a user works on. It owns
projects, tasks, checkouts, agent conversations, terminals and task apps, and
serves them to the desktop, to agents over MCP, and later to phones and other
engines. It is one native binary with no runtime to install.

This document is the contract between the crates. Read it before changing one.

## Goals, in order

1. **Correct.** Never lose a prompt, run one twice, delete uncommitted work or
   show a state that is not true. An outcome we cannot confirm is reported as
   unconfirmed, never guessed.
2. **Fast at any size.** Cost follows what is visible or what changed, never
   the size of the repository, the branch list or the transcript.
3. **Small.** Idle work is zero: no polling loops, no warm caches nobody reads,
   no helper process until a feature needs it.

## Shape

```text
 desktop / phone / peer engine        agents (Claude Code, Codex, OpenCode, Pi, …)
        │  HTTP + SSE + WebSocket              ▲ stdio / loopback      │ MCP over HTTP
        ▼                                      │                       ▼
 ┌─ server ───────────────────────────────────────────────────────────────── mcp ─┐
 │      chat        review      files      term      apps      browser            │
 │        └── session ──┐          │          │         │          │              │
 │             │        └──── work ┴──────────┴─────────┴──────────┘              │
 │          harness ◄── claude / codex / opencode / pi / antigravity              │
 │             └───────────────▼                                                  │
 │             git            proc             store             base             │
 └────────────────────────────────────────────────────────────────────────────────┘
```

Dependencies point down. A crate never reaches up; when a lower layer needs
something from a higher one it defines a trait that the higher layer registers
at start-up (`work::TaskResource` is the main example).

| Crate | Owns |
| --- | --- |
| `base` | Ids, `Error`, event `Bus`, `Flight` (coalescing), `Weighted` cache, time, limits, shutdown |
| `store` | SQLite file, schema, migrations, the writer thread and the reader pool |
| `proc` | Child processes and their whole tree, login-shell environment, line-delimited JSON over stdio |
| `git` | Every Git command, refs and status reads, diffs, worktrees, per-repository locks |
| `harness` | The provider-neutral conversation model and the `Harness` traits |
| `claude`, `codex`, `opencode`, `pi`, `antigravity` | Translate one agent's protocol and saved history to that model |
| `work` | Projects, repositories, tasks, the worktree pool, session rows, activity |
| `session` | One actor per live conversation: turn, queue, decisions, delivery receipts, delegation |
| `chat` | Transcript windows, display projection, the live chat stream |
| `review` | Task comparison, commit preview, per-turn change capture |
| `term`, `files`, `apps`, `browser` | Terminals, editor file access and artefacts, native task apps, browser host |
| `mcp` | The tools agents call. Thin: each tool calls the same service the desktop does |
| `remote` | The engine on machines that others reach: its home, versions, starting it, and the link between a desktop and it |
| `connect` | Elevenex Connect on a Linux server: identity, account, the relay and TLS to other devices |
| `import` | The first start on the data of the earlier, Node-based version. Can be deleted at the end of 2027 |
| `server` | HTTP surface, authentication, composition root, the `elevenex-engine` binary |

## Rules every crate follows

**One owner per piece of state.** Live state belongs to exactly one task or
struct. Others read a snapshot or send it a message. No global mutable state.

**Whoever starts something stops it.** Processes, watchers, timers and tasks
are owned by a value whose `Drop` or `close` ends them. Background tasks are
spawned on the engine's `TaskTracker`, never detached.

**Never hold a lock across `.await`.** `parking_lot` locks guard short, purely
in-memory sections.

**Blocking work leaves the async threads.** SQLite runs on store threads.
Parsing or diffing more than about 256 KiB uses `spawn_blocking`.

**Everything is bounded.** Every list has a limit and a cursor, every buffer a
byte cap, every wait a deadline, every cache a weight. When a bound cuts
something off the reply says so.

**Coalesce, then cache by identity.** Concurrent identical reads share one
`Flight`. Cached Git and transcript results are keyed by a cheap fingerprint of
their inputs, so invalidation is a comparison, not a guess.

**Push, don't poll.** Changes go on the `Bus` as small typed facts. Readers
wait on it. Nothing wakes when nothing changed.

**Mutations are at-most-once.** Writes that a client may retry carry an
idempotency key stored in the same transaction as the effect. After a crash the
engine reports what it can prove.

**Errors are typed at the boundary.** Return `base::Error` with a stable `code`
and a message a person can act on. No `unwrap` or `expect` outside tests except
for invariants proven on the spot, with the reason in the message.

**Arguments are arrays.** No shell strings built from paths, branches or
prompts. Every child gets an explicit working directory and environment.

## Storage

SQLite in WAL mode, one file, `engine.db`. A single writer thread owns the only
write connection, so `SQLITE_BUSY` cannot happen inside the engine and writes
queued together share one commit. A small pool serves reads. Times are integer
milliseconds in UTC and become ISO strings at the HTTP edge.

Inbox and Desk builds both used schema version 3. When a version 3 database has
Inbox tables and no Desk tables, the engine adds the Desk tables in one transaction
and keeps the Inbox data in place. If only some Desk tables exist, startup stops
because rebuilding an empty action journal could allow a request to run twice.

At its first start on a machine that has the `elevenex.db` of the earlier version, the engine takes
over what it holds, before anything else reads the new database. It only reads the old files, waits
for an earlier engine that is still closing and refuses to start beside one that goes on. `/api/info`
says what came over.

Transcripts are **not** copied into the database. Each agent's own files stay
the source of truth, so a conversation continued from a terminal still shows up
and nothing can drift. We read them incrementally by byte offset.

## Conversations

An adapter does two things: it turns the agent's protocol into `harness::Event`
values, and it reads saved history as `harness::Item` values. It holds no
queue, no receipts and no UI state.

Adapters normalize MCP calls into server and tool names before the
conversation renders their labels. Antigravity can expose a direct
`mcp_elevenex_<tool>` function or a `call_mcp_tool` wrapper. Both forms
identify the same tool in live activity and saved history.

`session` runs one actor per live conversation. The actor owns the turn state
machine, the prompt queue, pending decisions and the live tail of items. The
rules for steering, queueing, pausing after an interruption and confirming a
delivery therefore exist once, for every agent.

Codex and Claude Code use **Auto** when there is no saved permission choice.
New conversations remember the last mode used with that agent. Older and
imported conversations with no mode also use Auto. An explicit **Ask first**
is a saved choice. Auto leaves tool review to the provider.

A new conversation uses the person's default agent, or else the one used last. On a machine
without either it is the first in the menu that is known to be able to answer (`session/src/able.rs`).
What agents say is kept, and nobody waits more than 50 ms for one that has not said anything.

In **Full auto**, once the provider accepts the switch, the session approves
pending and incoming tool permission requests once each. It never saves an
allow rule. Plan mode suspends automatic approvals. Questions, plan reviews,
links and confirmations still go to the person. If delivery fails and the
provider is still waiting, the request returns to the person.

Claude Code changes permissions on its running process. Codex stores the
selection with `thread/settings/update` for future turns. For a turn that can
request approvals, `turn/settings/update` also routes subsequent reviews to
the person or to Codex's reviewer. That request names the active turn so it
cannot change a later one. Steps already under review keep their reviewer.

Codex fixes its sandbox and approval policy at turn start. Switching into
Full auto during a sandboxed turn lets Elevenex answer permission requests
but leaves the sandbox in place until the next turn. When an unrestricted
turn is still running after a more restrictive choice, the chat state carries
`fullAutoUntilTurnEnd`. The current turn continues without interruption.
The flag clears on completion or a switch back to Full auto. Elevenex checks
its own tool permissions against the new choice immediately.

```text
        prompt                 TurnStarted               TurnEnded
 Idle ─────────► Starting ───────────────► Running ───────────────────► Idle
   ▲                 │  definite refusal      │  ▲  decision needed        │
   └─────────────────┘                        ▼  │                         │ queue not paused
                                           Waiting                         ▼
                                                                     next prompt
```

A prompt is `pending` before it is written to the agent, `accepted` once the
agent owns it, `failed` on a definite refusal and `unconfirmed` if the engine
or the agent died in between. Unconfirmed prompts are never resent by us.
The text of an accepted prompt is kept until its turn is over. If the turn was cut off, the next
load of the conversation looks for it in the agent's own history. A message that is not there
would be gone without a word, so it is shown as unconfirmed.

`chat` merges saved history with the actor's live tail, by id, in one order,
and serves windows of it. A stream cursor names a feed, a history revision and
a position; if any of them is gone the client gets a fresh bounded snapshot.

## From a first message to a lead

A person types a message and nothing was set up before. `server/src/start` composes what turns that
into a lead at work. `work/src/find` knows the repositories, `work/src/held.rs` holds the message.

```text
 POST start ─► which repository ─► task + message ─► conversation ─► receipt
                                         │
               workspace ready, files in ▼
                                      keeper ─► Leads::run ─► the conversation has it
```

**Finding repositories.** `Work::repositories` lists at most 200, the last used first, from three
sources: those linked to open projects, the folders in which agents worked before, and a walk
through the home folder. Asking is what starts a search, and nobody is made to wait for it: the
reply has what is known by then and says with `searching` that more may follow. A search takes at
most ten seconds and is not repeated for two minutes. The walk is bounded in depth and number, skips
dependencies and our own checkouts, and never opens a folder for which macOS would ask the person.
Worktrees count as their repository, by the shared Git directory.

`Work::home_for` chooses for a message, in this order: the first path that was given, a path,
address or name in its text, the last used repository of the given project, the last used one of the
machine, and a new one in `~/code`. An address of a repository that is not on the machine is cloned
there. A repository that no open project has joins the given project, or gets one named after it.
Nothing that exists is changed. A name that could be a word counts only after one that leads to a
place, such as "in", and a very common one has to be marked. The examples in `find/mentions.json` are
the rule. The desktop app reads the same file in its tests, because it says where a message goes
before it is sent.

**Holding the message.** Table `start` (schema 5) has one row for each request. It is written in the
transaction that creates the task, and the receipt with task, conversation, project and repository
follows at once. From then on the engine has the message: the window can close and the engine can
restart. One keeper for each message waits until the workspace is ready and every announced file was
uploaded, and then starts the lead. The task shows what it waits for as `start`, `waiting` or
`failed` with the reason. What fails keeps the text, and `retry` on the task tries again. Files that
do not arrive for ten minutes fail it. Closing the task drops the message. Once the conversation has
it, the row keeps only that it was sent.

**At most once.** The request id of the window makes a repeated request answer with the same receipt,
also after a restart. The same id with other content is refused with `request-reused`. The exact
request to the lead is saved before it is made, each try under an id of its own, and the journal of
leads answers a repeated one with its receipt. A prompt is recorded before an agent can see it, so
after a crash our own database says whether the conversation has the message. Only when it certainly
does not is there another try.

A message has up to 64,000 characters, counted in UTF-16 units. Links to its files come on top. It
reaches the lead whole.

## Leads and linked work

A goal uses one ordinary task, its private integration branch and a single lead
conversation. `server/src/leads` composes the work, session, Git and document
services. `model.rs` defines the persisted plan and commands, `journal.rs` owns
claims, projections and restart recovery, `team.rs` owns assignments and
candidate checks, `repos.rs` owns the repositories of a goal and the lead's own
commits, and `choice.rs` owns preference changes. The HTTP routes and
MCP tool set call this same service. Role instructions live in `prompts.rs`.
Changing a role also requires reviewing the tool allowlist and the server-side
command checks. A prompt alone cannot grant access.

- MCP discovery returns a pre-encoded catalogue and instructions for an
  ordinary session, a lead or a worker. Promotion retires any warm connection
  before the first managed turn. Calls always check authority separately.
  `coordination.rs` serializes operations per goal. Repeated `lead_brief`
  reads return `unchanged` unless `full` is requested. Workers see only their
  assignment. The initial prompt, receipts and automatic return messages
  carry the revision, candidate and relevant task tips.
- **Handing in.** Work that nobody hands in is lost, so the engine keeps these rules itself.
  It reminds an agent in its own name, once for each state, when a turn ends well and nothing
  follows: no prompt, news, background work, decision or stop by a person. There is no timer and
  nothing is polled. Two things end in a reminder:
  - A worker whose ticket is still open. `reminder::hand_in` decides it in the transaction that
    ends the turn, so the lead hears of the next turn instead. If that brings no report either,
    the lead is woken and the plan says so, as below.
  - A lead that comes to rest although only it can go on (`leads/reminders.rs`): edits that are
    not committed, a result that is not combined, a task that never started, a candidate that
    nobody checked. Not while the goal is paused, closed or has an open question, and not while
    somebody works, is blocked or has taken a checkout over. What a reminder leads to can be the
    reason for one of another kind, never of the same.

  A reminder is a prompt whose id follows from what it is about, a ticket or the state of the
  checkouts. Its row is the record, so a restart does not repeat it. One that never reached the
  agent leaves no row. It gives way to every other prompt. It names Elevenex as its sender, so no
  window shows it as a message of the person, and it approves nothing.
- **Work that ended by itself.** A worker whose assignment is over without a report is `blocked`
  in the plan, with "Stopped without handing in" or the reason of its agent, such as not being
  signed in. `session::ended` decides it from the ledger alone, so a restart finds the same.
  `Leads::settle_ended` writes it when a conversation settles its work, before every command and
  when the engine starts. That is news and no decision: it raises the display revision only. The
  ticket is over with it, so it counts as one failure. What the engine cut off by stopping counts
  as none. The checkout is reserved and its scope is free, so the lead can dispatch the task
  again or give the work to another agent. `session` wakes the lead once, as for any return. A
  worker that a person stopped stays assigned, because they say what it does next.
- What the person reads at a glance has a length (`lengths.rs`). It is checked before a request is
  claimed, for all lines at once. A request of an agent that was refused and changed nothing frees
  its `requestId`, so the corrected call may have the same one.
- A goal is called what its first message begins with. `lead_plan` may name it better, and so does
  a `lead_commit` without a plan, as long as the name is still that one (`naming.rs`). A name that
  a person gave stays. A worker's conversation is called what its task is called.
- Leads and workers use their own shell tools for read-only Git commands,
  builds, tests and background jobs. The engine handles commits through
  `worker_report` and integration through `lead_integrate`. Reserve
  `run_terminal` for cases where the person benefits from typing or taking
  over, such as an interactive setup wizard. Both MCP initialization and
  managed prompts carry the same guidance from `mcp/src/instructions.rs`.
- A goal starts in one repository, its home. `lead_task` with the id or folder of
  another one adds that to the goal: one ordinary task there, made once per goal
  and repository, holds its private branch. That checkout is fenced like the
  home's and only the engine writes its history. A Git folder that no open project
  has is linked to the goal's project first. `Goal::repos` lists home first and is
  empty while there is only home, so such plans read as before. Home's task,
  branch and candidate also stay in the goal. Only `Goal::advance` and
  `Goal::publish` change them.
- Bases, overlapping scopes, integration, corrections and clean checks count within
  one repository. Two names of the same Git directory are one repository.
  Prerequisites and budgets count across all. A goal has at most 20 repositories,
  and 64 tasks and other repositories together.
- `lead_repos` lists repositories linked to open projects, those of the goal's project
  first, and after them at most 50 that no open project has (`Leads::elsewhere`). Those
  come from `Work::repositories`, have a path and no id, and are as complete as the
  search is at that moment. `searching` says that it goes on. The start prompt names up
  to 12: home, the rest of its project, and then whatever was used last on the machine.
- **Folders.** An agent may build and write in its own checkout, and in others only if
  it is given them when it starts. `leads::folders` says which, whatever the harness: a
  lead gets the checkouts of its other repositories, a verifier at work the copies made
  for it, everybody else none. They end with the assignment and with the goal. A builder is told
  where the combined work of the other repositories is, to read it.
- **A repository that joins later.** The agent of the lead is then outdated.
  `Sessions::renew` lets it finish its turn and background work, ends it before the next
  prompt and goes on with a new process in the same conversation. The actor does this
  itself and the checkout stays the lead's, so a message sent meanwhile is accepted and
  waits for the new agent. Until then `lead_task` answers with `access`, and a
  `lead_commit` for an untouched checkout there is refused with `folder-pending`.
- **Support.** The tasks of a goal that nobody converses in are its branches in other
  repositories and the copies for verifiers. The card names the open ones as `support`,
  at most 64. They are not the person's own tasks, and no list shows them as such. Those
  that only a person can help are in `troubles` too: `setup`, if the checkout could not be
  made, and `left`, if a copy stays although its verifier is put away, because there are
  files in it or somebody uses it. Closing the goal closes them all. Files that exist
  nowhere else are kept then, and the closed task says where.
- A verifier gets a snapshot of one repository and a copy of each other one the
  goal has changed, at its candidate (`Worker::pins`). The copies are released with
  its checkout. Its proof names the candidate of every repository. A change in any
  of them, or a repository that joins later, makes it stale.
- A lead edits only in checkouts that Elevenex made for it. In another repository it gets one with
  the first `lead_task` there, whose answer names it as `yourCheckout`. A small change there is
  for a builder, and a `lead_commit` without such a checkout says so.
- `lead_commit` commits exactly the files the lead names in one of its checkouts.
  It refuses if anything else changed there, if a builder owns one of them or if
  the candidate moved. Without a plan the first line of its message becomes the only outcome.
  `lead_plan` accepts such edits while branch and commit are where the plan says. Giving out and
  combining work need a clean checkout. The result needs the same independent check.
- `lead_dispatch` can add paths to the scope of a task, with the same check for overlaps.
- A lead may choose harness, model and effort for a worker, and raise model and
  effort when it dispatches again. `Sessions::choose_agent` checks the catalog before
  anything is made. A preset the person set for the role wins. A chosen agent gets
  the permissions the person uses with it, and never more than the lead has. Without a choice
  it is the person's default agent, or else that of the lead (`Sessions::usual_agent`), not the
  one used last somewhere. The start prompt lists the installed agents. It waits at most
  300 ms for their models.
- The first message is delivered whole. The plan keeps its first 8,000 characters.
- The display revision advances with each update. Progress notes leave the
  decision revision and ticket intact. Plans, integration, questions and
  results require a current decision revision. Combining a named tip and attaching a named
  document need one since the last message of the person. Answering, deferring, accepting and pausing name
  what they are about and are refused only if that has changed. Dispatch and hold check the
  worker. A report needs its live assignment ticket and session. Direct chat
  sends advance the decision revision in the prompt transaction.
- `desk.rs` builds the compact card with the plan. Decisions, unread answers
  and reviews can surface outside the newest task page. Interrupted leads
  and paused queues with undelivered work stay visible across restarts.
  `replies.rs` reads
  bounded previews from `lead_reply` (schema 4). The prompt transaction
  records the ask and only accepted prompts receive the turn's answer.
  A restart never sends an uncertain message automatically. Acknowledging an
  answer affects neither the plan revision nor a pending reply. A Desk
  follow-up uses `replyTo` to resolve a bounded excerpt from that goal's
  original exchange. Enqueuing the follow-up acknowledges that delivery
  in the same transaction. An unsuccessful enqueue leaves it unread.
- A claim reserves one change per goal. Repeating a completed request with the
  same arguments returns its receipt. A lost claim is marked unconfirmed on
  restart. Git, checkout creation and provider delivery can each outlive an HTTP
  connection. Inspect the saved state and checkout before issuing a new command.
- Each worker gets its own normal task and session. The actor registry fences
  every other writer. A takeover waits for the agents to exit and refuses to
  proceed while a terminal or app is active. The lead can hold work, but only
  the person can hand back a checkout. Stopping retains queued prompts. The
  handback checkpoint precedes the retained queue.
- Repositories have no default checkout count limit. A new task first tries
  the clean, unowned worktrees for the same Git common directory. Git switches
  a reusable worktree to the requested revision and refuses to overwrite
  conflicting ignored files. Other ignored files, such as build caches, can
  remain. When no checkout can be reused, each new one costs disk space.
  An explicitly configured engine threshold still supports the existing
  one-task recovery.
- `workspaces.rs` returns lead-created temporary checkouts after integration
  for builders, or after a final investigation or verification report. It waits
  for the agent to finish its turn and checks ownership, revision and activity. The copies of a
  verifier go before its own checkout, so no card names them as left open meanwhile.
  Changes, unsent work, a takeover or **Keep open** prevent automatic release.
  The task moves to finished history. Its branch or pinned commit, conversation
  and evidence survive. Dispatching a correction restores the original task
  and session in an available checkout, which may have a different path.
  Outside a lead, creators can repeat `finish_task` and `reopen_task` on their
  own temporary tasks. An explicit close or reopen by a person ends that cycle.
- A person can take back their last answer while no task that it affected is
  finished or held and no other question is open. The lead acting on the answer does
  not end this. The next command of a person does.
- A window that shows a plan sees what its agents do. `routes/events.rs` looks at
  the pulses in memory every 1.5 seconds for that stream only, reads the members
  once per plan change, and sends what reads differently. Nothing is written and
  no other window is told.
- `Sessions::assign_linked` opens the same delegation ledger as an assignment
  within one task. A lead gets one return of a worker, however often it was steered, with the
  whole note and up to 6,000 bytes of its reply. Turn completion, failure and provider decisions wake the
  caller without a window. A lead hears only of the first decision of each assignment, so that
  an agent which asks for every command does not keep it awake. It cannot answer one and goes on
  with other work. The person is asked on the Desk. The lead schedules the next tool call. It can reuse
  owners for corrections. A report, a preference answer and a provider approval
  have separate authority. Provider approvals stay in the original conversation.
- New goals have no parallel or assignment budget unless the person sets
  one. Existing plans retain their settings. Budgets cover dispatch, not
  provider billing. Overlapping builder scopes wait. A plan still fits in
  240,000 bytes with at most 64 linked tasks and 16 prerequisites per task.
- `evidence.rs` checks the verifier's snapshot, ordered criteria, measurements,
  counts and pinned image artefacts. A short observation accompanies each
  check, and `ran` names what was run for it, which is added to the note. A pass from reading
  alone is sent back once: some changes have nothing that could run. Only results on the current candidate count. A new verifier may name
  a failed task it replaces. The timeline keeps the failure and the fix.
- Only the clean, named checkout that holds a repository's candidate may receive
  a matching returned commit.
  Integration is local. Conflicts use the Git service's recovery path.
  An independent verifier works in a detached snapshot. Evidence must cover the
  current criteria in order and name the exact candidate. A changed candidate
  makes earlier proof stale. A trial references an explicit revision of a
  document saved by the lead. Local acceptance records a judgement only.
  Only an explicit workspace command can close a goal. `lifecycle.rs` verifies
  the candidate and the confirmed team. An optional push of each repository pins
  the accepted object ID and requires the named remote and same-named branch. Each
  push is recorded at once. If one fails the goal stays open, and the error names
  what was pushed and what was not, with the words of the server or of the local hook
  that refused it. The engine
  records the team, including automatically released tasks, before closing
  remaining workers and finally the goal. `closedTasks` in the receipt names the goal
  and the workers from the command. The branches in other repositories close as well and
  are left out, because desktops refuse a receipt with a task they did not name.
  Reopening restores that set locally. An interrupted close can continue
  without repeating a push. Agents have no publish, close or reopen tool.

## Git

The `git` CLI does the work that has to match the user's own Git: status,
fetch, commit, worktrees. HEAD and loose or packed refs are read directly from
disk because a process costs 20 to 40 ms on Windows; reftable repositories use
the CLI. Blob contents come from a pooled `cat-file --batch`. Diffs are
computed in process.

Mutations take a per-repository lock. Reads never do, and always run with
`GIT_OPTIONAL_LOCKS=0`. A global limiter keeps many repositories from
saturating the machine and lets interactive reads pass background ones.

Nothing that happens often goes through all files of a checkout or all of its history. How that is
avoided depends on what is there, never on a setting of ours:

- **New files** (`rescan.rs`, `folders.rs`). `git status` only checks the tracked files, with the
  file monitor if the person already runs one. New files can only be where a folder's time has
  changed, so we remember the time of every folder and ask Git about those places. `.gitignore`,
  `info/exclude` or a setting that changes means starting over. This pays from about 200 files on.
  `git status` does it all on Windows, where folder times cannot be relied on, where
  `core.untrackedCache` is off, and before a checkout with submodules is removed or reused.
- **Snapshots** (`overlay.rs`) are the last commit's tree with the changed files put in, instead of
  a tree written from a copy of the whole index. That copy is still used during conflicts and for
  more than 2000 changes. On Windows, where processes are slow to start, it is used up to an index
  of 1 MiB.
- **Long histories** need a commit graph. After a slow walk we have Git complete its own, unless
  that is switched off. In a shallow clone Git has none, so we write one that ends at the boundary
  (`graph.rs`, `graph_file.rs`) to `elevenex/graphs` in the Git directory. It takes about 75 bytes
  per commit.

All of these have to give the answer Git gives. `tests/large_checkout.rs` compares them after every
kind of change. `tests/existing.rs` in `git` and `files` measures them in a real repository.

A checkout that somebody follows is watched. In a large one that takes seconds to begin, so nobody
waits for it: `Work::follow` returns, and publishes a change once the watch is there.
`Work::checkout_state` names the state it is in: the watch, how often it reported something, and a fingerprint of HEAD, the index and the refs that
matter. `review` keeps its last comparison under that name, so asking again costs no scan. Nobody
else may rely on it: without a watcher there is no name, and a commit always looks again.

## Network surface

One listener: loopback TCP locally, a private Unix socket or named pipe on a
[server](#servers), where agents get a loopback port that serves only `/api/mcp`. Every request resolves to a
`Principal` before routing:

| Principal | Granted to | May use |
| --- | --- | --- |
| `Native` | The desktop's main process | Everything, and may mint client sessions |
| `Client` | One window or phone, 15 minutes, revocable | The client API for its role |
| `Agent` | One conversation's MCP token | MCP tools, scoped to that conversation |
| `Peer` | Reserved for engines in the same environment | Nothing yet |

`Native` is whoever knows the key of this start, in `X-Elevenex-Key`. It is asked for
on every platform and transport, because loopback and even a pipe can be reached by
other programs, and by other accounts where nothing forbids it. The link of a server proves
the key once for each connection and is `Native` from then on. Only `/health` and
`/api/info` answer without; they say nothing but the version.

**The workspace stream.** `GET /api/desktop-workspace/events` tells a window what changed since a
position, `<run of the engine>:<revision of the Bus>`. The `Bus` remembers when each topic changed
last, not every change, so an event is the sum of what the window has not been told, with the rows as
they are when it is sent. A slow or absent window costs nothing. A position of another run, or one
the `Bus` has forgotten, is answered with `reset`. `web/sse.rs` owns framing, heartbeats and the
position; the chat stream uses it as well.

Services take the principal's scope as an argument and check ownership
themselves, so a new transport cannot bypass a check by forgetting it. Ids are
local to an engine; `/api/info` carries a stable `machineId`, and the pair is
what a future environment will address.

## Processes

The desktop starts the binary directly and writes one line of JSON to its stdin:
`{"data": folder, "key": …, "listen": {"port": 0} | {"socket": path} | {"pipe": name}}`.
Nothing of this can be seen in the list of processes. The engine answers with one line on
stdout, `{"version", "port"}`, as soon as it listens; stderr is its log. End of file on
stdin means the owner is gone and the engine shuts down, unless it was told to `stay`.
A lock in the data folder keeps a second engine out; it waits a few seconds for one that is
closing. On Windows every child
lives in a job object that dies with the engine; elsewhere each child leads its
own process group. Nothing else supervises the engine.

Two features need JavaScript because the agent's code is JavaScript: Playwright
scripts and the Pi extension. The browser host is a Node program started on
first use and stopped when idle. The engine itself never needs Node, and brings one
to servers together with all that Chromium needs.

`proc::Environments` captures the login environment on demand. A missing
program or an explicit catalog refresh replaces that snapshot for future
launches. Windows supplements the inherited search path with machine and user
Path entries. On Unix the login shell supplies the environment.

The first launch in a directory checks for tool configuration up to the
repository root. With no markers it reuses the login environment. Otherwise
the installed mise and direnv can each supply a JSON export, in that order.
The tools decide trust. The engine never sources project files or grants
approval. Up to 64 directory snapshots live until eviction or refresh.
`harness::ServerPool` shares a CLI only across equal environments. The live
driver's event sender pins its server through shutdown. At most three server
profiles per agent stay resident unless all are busy. Codex still assumes a
single CODEX_HOME for locating saved conversations.

Showing the windows of an app needs the system's own interfaces, which are C++, Python
or Objective-C. Each app of a task has one small helper for that, `app-host/`, which
is also the root of its process tree (`crates/apps/native`).

## Servers

On a machine that is reached from other computers the same binary has more uses. It finds
its home from where it lies, `~/.elevenex/server/engines/<version>/elevenex-engine`:

```text
 desktop ── ssh, or Connect ──► bridge ── socket + key ──► serve
                                  │ starts one if none runs,
                                  │ and settles which version it is
```

- `bridge` is what a desktop starts there: a small process on standard input and output,
  one for each connection. It carries many streams, see `remote/src/frame.rs`. It says
  `waiting` while an engine that is too old for its desktop is in use, `ready` with the
  version it found, or `failed` with a sentence for the person.
- `serve` is the engine. It belongs to nobody and stops ten minutes after the last
  desktop, busy conversation, terminal and app is gone (`server/src/glue/usage.rs`).
- `connect …` joins a Linux server to an account and is the service that lets devices in.
- `uninstall` takes it off the machine.

**Nothing records what runs.** Whoever wants to know connects to the socket; a lock on
`run/starting` makes two who come at once start one engine. So there is no file that a
crash could leave wrong.

**What every version keeps.** Desktops and engines of different versions meet here, so
these never change, whatever `PROTOCOL` says: the greeting (`remote/src/key.rs`),
`GET /api/server` with who uses the engine, and `POST /api/server/stop`. New capabilities
can be advertised as optional fields in the server event. For example, the SSH bridge
requires `leads: true` for Desk reads and `optionalLeadLimits: true` for commands
with nullable worker limits. An omitted field means the capability is unavailable.
Older bridges ignore fields they do not need. Incompatible protocol changes
raise `PROTOCOL` in `remote/src/lib.rs` and
`ENGINE_PROTOCOL` in the desktop together.

What a server lacks is brought when it is needed: the browser host is fetched when an agent
first wants a browser (`browser/src/delivery.rs`), and the app helper for Linux is part of
the binary.

[Servers](../desktop/REMOTE_DEVELOPMENT.md) describes the desktop's side and the ways to
build and try engines for other systems.
