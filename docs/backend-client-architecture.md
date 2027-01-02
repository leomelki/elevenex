# Desktop backend client

How the page gets what the engine knows, and how it changes something. The product model is
**project → task → sessions**: a task owns a branch and a workspace, conversations belong to a
task, repositories are resources of a project.

The types are in `packages/shared`, their validators in `packages/shared/src/backend-http` and
`apps/renderer/src/app/backend/http`, the routes in `apps/engine/crates/server/src/routes`.

## What a window reads, and what it is told

A window reads what it shows once and is then told what changes. Nothing is polled.

| When | Requests |
| --- | --- |
| The app opens | `projects` and `tasks` side by side, then the two streams below |
| Another task or conversation | its chat stream, and the workspace stream for that task |
| Something changes | none: the rows come with the stream |

`GET tasks` brings a page of tasks **with their conversations**. `task` and `session` ask for the
part of the list that has them, so a link or a saved selection needs no second request; without
`state`, the answer is of the list the task is in. The rest of a list (older, nested, archived
conversations) is read when somebody opens it.

`GET events?task=<shown task>` is the workspace stream. Its events are `WorkspaceChange`:

- `tasks` and `sessions` are complete rows as they are now, `gone` are deleted conversations,
  `activity` counts for the rail, `projects` means that the list of projects is to be read again.
- `terminals`, `apps` and `artefacts` name tasks; whoever shows such a list reads it again.
- `git` is the state of the checkout of the shown task, at once and after every change. The
  engine watches that checkout for as long as a window follows it.
- `reset` means that something may have been missed: read the lists again, quietly.

Both lists carry `changes`, the position from which to follow; every event has its own. A
stream that was cut goes on after the last position, and what happened meanwhile comes as one
event. The engine answers `reset` when it does not know a position any more.

`WorkspaceFollower` owns the stream, `WorkspaceOutline` the rows. **A change can overtake the
answer to a request.** `WorkspaceOutline.during` therefore applies the changes that came while a
request was under way once more after its answer; use it for every request that answers with
rows. A quiet read keeps the objects that did not change, and lists that somebody opened further
stay until they have been read again, so nothing blinks.

## A first message

Someone can write before there is a project, a task or a conversation. Two requests are enough.

`GET …/start` (`workspaceStartOptions`) says what the message can be sent with: the repositories of
the machine, the installed agents, the presets, and the catalog of one agent, `provider` or else the
usual one. It answers at once with what is known. `searching` means that more repositories may
follow, and `catalog` is `null` until that agent has answered. With `wait=1` it answers when the
search has ended, after ten seconds at most. A window asks both ways: once to show something, and
once with `wait` to complete it.

`POST …/start` (`workspaceStart`) takes the text and, all optional, a project, 1 to 20 `paths` of
which the first is home, a preset or an exact agent, and up to 8 files by name and size. Without a
path the engine chooses the repository, and it makes one if there is none. The receipt names the
task, conversation, project and repository. It usually comes at once. A clone is waited for, up to
125 seconds.

- **The request id** belongs to the message. The same request again, also after a lost answer or a
  restart, returns the same receipt and starts nothing. With other content it is refused with
  `request-reused`.
- **The engine holds the message** until the workspace is ready and its files are there. Upload them
  after the receipt with `sessionChatUpload`, by the name and size that were announced. The window may
  close.
- **`WorkspaceTask.start`** is there for as long as the message is held, in every list, read and
  change of the task, with the text as it was typed. `failed` comes with the reason. Retrying the task
  tries again, closing it drops the message. When `start` is gone the conversation has the message, and
  what becomes of it is shown there.
- The conversation can be opened and set up meanwhile. Do not send the same text there.

## Desk and lead requests

The ordinary workspace scope can read `GET …/leads` and `GET …/leads/{task}`.
A Desk page holds up to 32 leads before a task ID. The first page also pins the
top 32 open questions, up to 32 leads with unread replies, 16 results needing
review and 16 interrupted leads or paused queues. It can include 16 goals
for the selected `project`, a selected task's
owner, and two earlier pages named by `keep` (up to 64 comma-separated task
IDs). Pins are deduplicated against the page. Each card includes the project
name so the Desk still identifies a project outside the rail's page. A goal over
several repositories names them in `repos`. `support` lists its open tasks that nobody
converses in, at most 64. The sidebar never shows those as the person's own. The few
that only a person can help are in `troubles` and stand under their goal in the sidebar,
also while its tasks are folded: a failed setup opens the page of that task, a copy that
was left open opens its changes. All three are absent when there is nothing to
name. Provider requests
include only the destination and labels. The original conversation still
renders and answers them. Workspace changes name the affected lead IDs in
`leads`. The workspace-scoped `LeadStore` coalesces these with changed session
rows and fetches the visible plan. Its HTTP parsers check response identities
and bounds.

A page also names the conversations that are `running`. From then on the store
counts by session rows. What an agent does changes too often for that, so
rows do not announce it. Only a stream that watches a task of a goal
(`events?task=`) gets `doing`: one line for each agent of that goal that is at
work, sent when a line reads differently, at most every 1.5 seconds. It is
complete, so an agent that it does not name has stopped. `running`, `doing`,
`harness`, `better`, `dated` and `chosen` are optional. Without them the plan
shows the saved notes, no winner per measure and no times.

`POST …/leads` takes a task ID, expected plan revision, request ID and typed
command. The response identifies the owning session, new revision and any child
or prompt created. An uncertain reply triggers a read. Never send the operation
under a fresh ID on reconnect. A Desk question has its own ID and optional
free-text answer, separate from a message asking for more information.
Task conversations use the normal chat endpoints and outbox.

Lead messages from either composer carry the original delivery ID. The Desk
shows one short preview per goal. Its oldest unread answer takes priority
over queued asks. A waiting message with `held` needs the user to resume its
queue. A detail carries up to eight messages, newest first, with matching
transcript item IDs and tasks created during each reply. A `tell` can name
the delivery it answers in `replyTo`. The engine supplies the context from
that goal and acknowledges the old answer when recording the new prompt.
A `read` names a specific answered prompt and
does not advance the plan. The focused conversation can acknowledge a
specific completed turn. Merely loading a hidden transcript cannot.

A Desk page advertises `optionalLeadLimits`. With it, blank limits send `null`.
The first release accepting nulls always included `started` on Desk pages, even
when empty. The client recognizes that release when the flag is absent. Older
Connect hosts require both numbers. The form shows their original defaults of
3 simultaneous agents and 24 assignments, editable within 1–12 and 1–200.
The store checks the selected machine's limits before creating a goal's task.

The engine enforces 40 characters per
outcome, 60 for the headline, 50 per open point and 120 for an observation.
A measurement, count or set of saved images can accompany the observation.
An image is opened through the existing artefact client using the checking
task, document ID and saved revision. No URL from a plan is loaded.

A close command carries the accepted candidate and exact list of linked tasks.
An explicit remote requests a push before closing. A null remote keeps it
local. Desktop retires browsers only for a matching, bounded `closedTasks`
receipt. It names the goal and tasks from the command and nothing else. The branches of
the goal in other repositories close too. A closed task whose files were kept says where
they are in **Closed tasks**. Recent closures on Desk can be reopened without affecting the remote.

## The selected conversation

`GET …/chat/events` begins with a page and goes on with what changes. The page has the newest
rows (up to 2,048 records, 80 turns or 2 MiB), `before` where history goes on, and the state:
harness, models, presets, queue, decisions, running work. Later events have changed rows, and the
state only when it differs. `after` continues after a break; `known` describes rows that the
page still has, and the answer then names ranges to reuse instead of sending them.

- **History** is read in pages with `before` and `following`. The store reads one page ahead.
- **Finished turns** arrive folded: their prompt, the reply, counts and changed files. The
  activity is read with `turn-work` when somebody opens it, evidence of a tool with
  `tool-details`, the rest of a long text with `content`, pictures with `media`.
- **A conversation at work** is shown as it was known until the engine has answered. Commands
  wait for that answer (`confirmingLiveState`).
- **The queue** is in the order in which it runs. `reorder-queue` names every waiting message, so
  that nothing is lost when one was sent meanwhile. `queueHeld` says why nothing starts by itself.
- **Undelivered messages** (`undelivered`) stay until somebody sends them again or discards them.
  `unconfirmed` means that the agent may have it already.
- **Delegation**: `delegation.parentWaiting` is set while the conversation that asked does nothing
  but wait for this reply. `work.sessions` are the conversations this one started.

### Sending

A prompt carries an id that the page chose. The engine records it before it answers, so the
same id never runs twice, and `GET …/chat/delivery/<id>` says how far it has come. A send
without an answer is looked up and never repeated. What was written while the machine was away
waits in the outbox; main keeps it on disk (see [below](#a-machine-that-is-away)).

## Changes

`review/files` lists changed files for one of three comparisons and `review/file` a window of one
file. A `revision` names what was compared: ask for further pages with it, and `changes-moved`
says that the files are different by now. While a window follows the task, an unchanged checkout
is not compared again.

In a very large repository a first list comes before everything is known. `settling` says that Git
is still comparing and `uncounted` that lines are missing; the review asks once more with `exact`,
which waits. `tooMany` replaces the list when it would be of no use.

`commit-preview` is the same for committing, with what a selection amounts to. The page reads it
when the pointer or the focus reaches the button, and keeps it while `changesRevision` of the Git
summary is the same.

The changes of one reply (`chat/changes`) compare the checkout before and after the turn.
`notice` says so when that is not exactly known, `sources` offers what the agent's own file tools
reported.

## Renderer HTTP and native operations

Angular uses a framework-independent Fetch client for engine info, workspace
reads and writes, task review, chat and live SSE. No per-method preload calls,
Electron IPC handlers or page acknowledgement messages are needed.

```text
Angular feature -> BACKEND_API -> scoped HttpClient -> Fetch
                                                         |
                                      desktop transport  |  future web transport
                                                         |
                         private HTTPS origin in Electron    same-origin service
                                      |                            |
                          local engine or SSH forward              |
                                      +----------------------------+
                                                |
                                 /api/client/v1/... (the engine)
                                 authenticate, authorize, dispatch
```

**Connection setup.** The desktop session owns the exact virtual origin
`https://backend.elevenex.invalid`. The app needs neither loopback port wildcards nor
another listening server. When a window uses a scope for the first time, main opens a
session for it at the engine (`POST /api/desktop-client/sessions`, with the engine's own
key): a token for 15 minutes, for this window and scope only, that can be revoked. A window
that shows the review of one task gets a token that reads the changes of that task and
nothing else. The token of an ordinary window can do much, including Git changes and
prompting agents. Treat origin isolation and cleaning of rendered content as security
boundaries.

**Requests.** The session router checks who asks: the main frame of a window of ours, its
current scope, and general limits. A one-use request ID connects a cancellation in
Chromium with the right request to the engine. Electron drops the caller's headers and adds
the window's token and scope. The engine's key never goes along: `/api/client/v1/` knows
only tokens. The engine checks token, scope, origin, role, method and resource before it
does anything (`crates/server/src/web`). There is no general proxy.
Main checks individual and group finish receipts to retire the corresponding task browsers.

**Refusals** carry `{code, message}`. The words come from the engine and are written for the
person; show `error.message`. Decide by `error.reason`, which is the engine's code, never by
the words. A window for a single review gets no words that name anything else.

**Compression.** For a server, GET requests ask for gzip; event streams are flushed
after each event. Limits count the decoded bytes. Local requests are not compressed.

**Lifecycle.** Reads wait for one session together. It is renewed before it runs out, while
requests go on. A new scope, another document, a closed window and quitting abort what is
under way and revoke the session. A 401 throws the token away and the next request opens
another; a 403 refuses that one operation. Nothing is ever tried again with the engine's key.

There is one contract. App, engine and page come from the same build, so there are no
capability flags, versions or fallbacks to negotiate, and none should be added. A future web
host needs an authenticated origin of its own and its own way to open sessions. Never give
the engine's key to JavaScript of a page.

| Location | Responsibility |
| --- | --- |
| `packages/shared/src/index.ts` | Separate `BackendApi` and `ElevenexBridge` contracts |
| `packages/shared/src/backend-http` | Portable chat codecs shared with desktop drafts and review |
| `apps/renderer/src/app/backend/http` | Named requests, DTO mapping, retries of interrupted streams, deadlines, cancellation and coalescing |
| `apps/renderer/src/app/backend/backend-client.service.ts` | Ordered state subscription, transport selection and disposal |
| `apps/engine/crates/server/src/web` | Who asks, what they may use, and errors |
| `apps/desktop/src/backend-client/client-sessions.ts` | Opening, renewing and revoking a window's token |
| `apps/desktop/src/backend-client/gateway*.ts` | Window isolation, credential injection and byte streaming |
| `apps/desktop/src/backend-client/terminal-view.ts` | The channel between a terminal on screen and the engine |

Machine lifecycle, SSH setup, native windows, local drafts, terminal ownership,
editor and browser integration, app viewers and artefact leases use the typed
preload. These resources have native ownership beyond a browser API call.

## Using the HTTP client

Inject `BackendClientService` for connection state and `BACKEND_API` for
requests. The connection service subscribes before the initial snapshot and
ignores older revisions. A scope identifies one window and engine generation.
Restart, reconnect, environment change and document reload rotate the scope.
Never persist it. Capture the scope alongside the selected resource.

```ts
private readonly api = inject(BACKEND_API);
private readonly backend = inject(BackendClientService);

async loadTask(scopeId: string, taskId: number) {
  const result = await this.api.workspaceTask(scopeId, taskId);
  if (this.backend.state().scope?.id !== scopeId) return;
  // Check that the selected task is still current before applying the result.
}
```

The portable client accepts a transport and a selected scope. A future web
host can supply a same-origin Fetch adapter
with `createBackendApi(client)` and `client.select(scope)`. Supply an authenticated
same-origin deployment and a host-specific scope lifecycle before deploying on
the web. Fetch omits cookies by default. Call `client.dispose()` at teardown.

Each client admits up to 64 concurrent operations. Identical pending reads
share work within a scope. Mutations never share a promise or replay after a
disconnect. Scoped cancellation also guards against late replies. The default
deadline is 30 seconds. On remote connections a progressing normal JSON read
can continue for up to 180 seconds, with a 30-second idle timeout. Short probes
and mutation deadlines stay fixed. A remote chat opening allows 30 seconds for
headers and 180 seconds for a complete first page. Silence after headers still
triggers reconnection after 40 seconds.

Git summaries, close and commit previews, and both task review reads can wait
for a filesystem scan before any response bytes arrive. Their engine deadline
is 165 seconds, followed by a fixed 180-second client deadline within the
desktop's 190-second lease. Scope changes and explicit review cancellation
still end the client request immediately.

A remote JSON GET can retry once after a transport interruption or a 502, 503
or 504. An explicit `git-timeout` or `still-running` response from the engine
ends the request so the client preserves the cause and avoids starting the
same work again. The retry shares the original deadline, uses a fresh request ID, waits
300 to 749 ms with jitter and participates in a per-scope budget of four retries
per five seconds. Cancellation interrupts that wait. POST previews, writes,
invalid replies, rate limits and authorization failures are never retried by
the HTTP client. Chat streams resume separately from the last applied cursor.

Expected errors use `BackendResult<T>`. Feature stores compare uncertain writes with
what the engine has saved.

Inspect individual requests in Chromium's Network panel. For timing and byte
counts without retaining URLs, attach a `PerformanceObserver` for `measure`
and filter by `elevenex.backend.http`. Each entry's detail contains a random
request ID, method, route template, HTTP status, bytes read, elapsed time and
transport outcome. Query strings, bodies and scope IDs are excluded. Entries
are cleared immediately after recording. Treat raw Network panel exports as
sensitive because they can include transcripts and file names.

## Adding a frontend feature

1. Define the smallest named method on the appropriate HTTP interface and
   use the engine's route, or add one in `crates/server/src/routes`.
2. Implement the method in the corresponding renderer HTTP module. Validate
   inputs, use bounded queries and bodies, and map validated replies into
   shared DTOs. Include all result-shaping inputs in a read key. Mark writes
   explicitly and give long operations an appropriate deadline.
3. Say who may use the route when you add it (`Access` in `crates/server/src/web/route.rs`)
   and how large a body may be. Add the call to `crates/server/tests/desktop/check.ts`, which
   runs the page's client and its validators against a real engine. Never forward a
   destination, credential or header that a page supplied.
4. Inject the API into the feature owner. Preserve selected-resource checks,
   cancellation and bounded caches. Exercise the API with a fake transport in
   Angular tests and the scoped route in native smoke tests.
5. For operations requiring desktop privileges, add a typed native operation
   instead. Follow the [desktop IPC guide](../apps/desktop/README.md#add-an-ipc-channel)
   for sender validation, runtime permissions and cleanup.

Cache domain data only with a defined owner and eviction policy. Keys include
scope plus resource identity, query and cursor. Keep entity data separate from
bounded ordered page IDs. Release task/session observers on navigation; clear or
replace caches on environment changes. Scope readiness alone does not mean a
previously selected task/session still exists: reconcile its IDs first.

## Large repositories and live data

- Ask for pages with a stable order and a cursor. Do not read everything to filter in the page.
- Follow only what is on screen. Bound every buffer; when one overflows, read that part again.
- Distinguish state, of which the newest is enough, from output, of which nothing may be missing.
- A reply counts only if its scope and what is selected are still the same.
- A new scope invalidates old work. Reconcile selected ids before using them.

## Changing something

Expect one of three outcomes: done, refused, or **unknown** when the connection broke after the
request was sent. Never repeat an unknown one by itself. Say so, and compare with what the engine
has: a delivery by its id, a new task by its `requestId` (`GET task-requests`), Git by a new
summary. Cancelling a request does not undo what the engine has already accepted.

**Agents may change the engine as part of a frontend feature.** Improve what is there, add
routes and events, change the inside. Prefer fixing a limit of the engine to working around
it again and again in the page.

Change both sides together, and the check above with them. Nothing is released, so there is
no other version to keep working. Data of the engine is changed by migrations in
`crates/store`.

## A machine that is away

What was shown stays, marked as not current, and writing goes on. Only writing that was never sent
leaves the outboxes by itself once the machine is back; prompts and changes that were sent never
do. Main keeps waiting writing in a private file beside its settings, through two named
operations. A record is marked as being sent before it is, so that after a crash it counts as
unknown. The page stores nothing itself.

SSH is tried again for ten minutes. Waking up or another network starts it again. A failed sign-in
or an unknown host key always needs a person.

## Terminals

| | |
| --- | --- |
| List, create, act, close | `task-terminal:*` over IPC, to `…/tasks/:id/terminals` with the engine's key |
| What a terminal shows | `task-terminal:view`: a `MessagePort` in the page, a WebSocket to `…/terminals/:id/view` in main |
| Contract | `packages/shared/src/task-terminal.ts` and `task-terminal-values.ts` |

Terminals are not part of the page's HTTP API, because they start programs of the person.
Main validates every request, adds the owner of this start of the app and passes output
through without reading it. The page validates what the engine sent. Flow control, size,
numbering of input and answers to programs are the engine's; see
[how the page uses it](../apps/renderer/src/app/task-terminal/README.md) and
[`crates/term`](../apps/engine/crates/term/src/lib.rs).

Lists are read again when the workspace's event stream names the task. Closing the last
window or quitting ends the terminals of this start of the app before its engine stops; on a
server, as far as the connection allows. Why a view ended is logged in main's console in
development, without output, input or keys.

## Task app viewers

The workspace stream names tasks whose apps changed, and the list is read again. Each view of an app
has a port of its own, like a terminal: the desktop's main process passes bytes and words between
the window and the engine's WebSocket without reading them. Whoever looks says which picture it has
painted, and the engine sends no more until then. See [task apps](task-apps.md).

## Checks

`crates/server/tests/desktop/check.ts` runs the page's client and validators against a real
engine; `cargo test -p server` starts it, once plain and once compressed.
`crates/server/tests/desktop/measure.mjs` times the routes on a repository of your choice. In the
previews, `preview/workspace-rows-fixture.ts` and `preview/session-chat-fixture.ts` push changes
as the engine does.

Run `pnpm desktop:lint`, `pnpm desktop:test` and `pnpm desktop:build` from the root.
