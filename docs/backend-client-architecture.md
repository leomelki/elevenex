# Desktop backend client

The selected conversation opens with a cursorless progressive JSON read or SSE
watch carrying `opening: true`. The engine returns the compact transcript in one
snapshot when it fits 2,048 projected records, 80 prompts and 2 MiB. Reply blocks
inside completed turns count toward the record budget. The option applies only
to the opening snapshot. Reconnects, live events and adjacent pages keep their
existing bounds. Older engines ignore the query option and page normally.
The renderer fills earlier history in the background while live updates continue.

An engine that returns `cacheVersion: 1` on an opening supports a conditional
reopen. The reader sends `known`, a bounded validator for its exact cached
display rows, on the next cursorless opening. The engine samples saved history
and the live overlay in the usual order and compares the resulting window. It
returns the current runtime state, history edges and fresh replay cursor. The
reset represents matching rows as ranges into the supplied cache and sends
the other rows in authoritative order. A continuing tip can carry just a text
append or an updated full-text reference. A finished turn can replace its raw
activity with its saved summary, including when another turn has already begun.

The shared cache codec groups rows at recent prompt and tip boundaries and
caps the request at 48 blocks and 4 KiB. Each SHA-256 digest covers complete
canonical JSON values, including IDs, order, tool receipts, media references
and change metadata. An ID hash only locates candidate rows. The engine checks
the fresh projection even after feed eviction or restart. Unmatched blocks
travel as ordinary rows. The shared codec validates reuse ranges against the negotiated
request. The renderer applies them atomically to the same immutable snapshot
before acknowledging the stream. An unusable conditional opening can retry
once with an ordinary read. Subsequent updates continue from the new live cursor.

Window mode caps latest reads at 320 records / 2 MiB. Ordinary progressive
reads and adjacent pages in both modes use 80 records / 512 KiB. The client validates
the requested profile and the reply, with a 4 MiB transport limit. With the
window-mode override, an uncached opening still pending after 1.75 seconds
switches to small progressive pages for the application connection. The root
`SessionChatLoadingPolicy` owns that transient choice separately from connection
state and per-chat drafts. Scope rotation and application restart reset it.
The renderer cancels superseded reads and discards stale replies. The backend
shares in-flight hydration with the replacement.
The progressive profile opts into completed-turn summaries with
`summarizeCompleted` and also requests summaries for small recent turns with
`summarizeRecent`. A summary occupies one paging entry at the prompt and
advances past the saved turn's last source item in the forward direction.
Its versioned `sessionChatTurnWork` read keeps hidden activity out of initial
history, including when a single turn spans hundreds of tool records. The HTTP client
requests `complete=1` on the first compact timeline read and validates the
turn, revision, offset and reply bounds under the same cancellable window
lease. A complete response is bounded to 4 MiB and 32,768 source slots. The
backend returns HTTP 413 if either limit would require continuation. Older
engines can return ordinary work pages or compact batches. The renderer
collects those replies before showing the timeline. Older clients retain the
existing page formats and limits.
Completed turns reconcile repeated row identities before computing the visible
reply, counts and activity offsets. Both history formats use the same saved
change reconciliation as Review and can carry full line totals with their
three-file turn preview. Compact prompts and replies carry display text, media
references and message metadata. The enclosing summary carries change paths,
statuses and counts. Review loads file contents and diff lines separately.

The backend counts the UTF-8 bytes of each serialized history record, including
its summary and references, against the page budget. Candidate collection also
stops at 40 completed-turn summaries per ordinary page. The opening snapshot
can include up to 80 prompts. The renderer separately bounds
its retained window, counting the reply blocks inside a summary.

Both history modes and turn activity reads can opt into `deferToolDetails`.
Tool records then carry headings and versioned evidence addresses while their
input and output strings stay empty. `sessionChatToolDetails` fetches one tool
record and an optional related receipt under the same scoped, cancellable
lease. The HTTP client checks the exact task, session, item IDs, evidence revisions,
pairing and payload sizes. The backend rechecks session ownership and serves
matching evidence from a bounded per-feed cache or from the provider history
and live overlay. Optional call and receipt references keep the same evidence
pair accessible when a history window or activity page splits the operation.
The engine resolves missing peers in one pass over the available source and
caches up to 1,024 saved offsets per feed without retaining their payloads.
The evidence cache favors the requested paging edge, including the
newest rows on the initial open. It retains up to 256 records and 1 MiB of
UTF-8 string data per feed. History revision changes invalidate the engine cache.
Provider notices arrive as ordinary system or error records with optional
display metadata for the title, category and tone. The record text carries the
title and any displayable detail, so older desktops can still read it.
Recognized user stops stay attached to their turn, including turns with partial
assistant output. The completed-turn summary carries the outcome before its
activity is opened.

Provider history is the durable source for notices. When the live protocol
reports an event before history has it, Claude and Codex retain up to 64 recent
activity records and 256,000 characters of text per session. Saved records replace the live
copies when they arrive. Runtime-only events are available for the lifetime of
that engine session. Claude tool completions carry child identity only when the
provider or the parent turn supplies the association. Native inspection keeps
its existing ownership checks and uses the same notice projection as main chat.
OpenCode V2 reads one provider page per inspection request and only advances the
provider cursor after the desktop has consumed that page.

Long message records include a bounded inline prefix and a revision and length
for their complete display text. The existing scoped content read accepts that
reference and returns up to 16,000 UTF-16 code units per page. The engine
checks the exact text at the advertised length, so appends can continue while
the renderer reads a prior version and rewrites cannot mix content pages.
Clients keep the history and stream cursors independently of message text.
The original unversioned content read remains available for tool evidence and
older clients. When connected to an older engine, the renderer also uses that
read to fill in marked message previews and checks the active reply for growth
after its preview stops changing.
See the
[session adapter](../apps/renderer/src/app/session-chat/README.md) for policy and
cache ownership. The backend feed reuses emitted cursor offsets and prompt spans
within a history revision, and skips transcript projection on idle heartbeats.
The provider still supplies the complete source snapshot for history reads.

### Task changes review

Engines advertising `taskReview` serve task-scoped file lists and diff pages
through the named `taskReviewList` and `taskReviewFile` operations. The engine
resolves the worktree from a ready task and shares its existing Git scheduler
and comparison caches. The detached window receives a main-owned task context
and uses a separate backend scope on the same machine configuration. Git
queries use the selected comparison, a revision and bounded cursors. File
continuations also carry the patch revision so concurrent edits cannot mix
line windows. The file reply can include hidden ranges. Expanding one sends
its original patch row, edge and cursor through the same file operation.
The engine checks both revisions and returns up to 20 unchanged lines from
its cached file contents. Filter and pagination reads reuse a bounded in-memory summary.
The existing turn endpoint remains usable with older engines. An optional
path filter searches all files for engines that advertise task review.

### Project rail activity

The HTTP client requests `activity=true` on the existing project page. Each row then
includes `activity: { running, attention }`. The page's `totalActivity` spans
all nonhidden, unarchived projects. The engine looks up only live candidate
session IDs from runtime and hook events, joins their task and project ownership,
and applies the sidebar's agent turn status. Waiting and failed turns count
toward attention. Detached commands alone do not count as running agents.
An empty candidate set skips the activity query. Existing navigation revisions
refresh the counts. Omitting the option preserves the original response.

### Sidebar priority sessions

Engines advertising `sessionPriority` accept `state=priority` on the existing
task session read. This returns bounded descending-ID cursor pages in
chronological display order, with a `parentSessions` list for referenced roots
outside the page. The engine selects candidates from live activity IDs and an
index of unseen completions, then applies the same activity projection used by
ordinary navigation, including delegation and child archive confirmation fields
on both priority rows and their parent context. The cursor advances over candidates even when one no longer
qualifies. The client validates statuses, scope, context and cursor progress. The
workspace reconciles priority data alongside each visible task's history, and
existing session events invalidate both reads. Legacy history and archive
requests keep their existing pagination and shapes.

### Selected chat stream

Engines advertising `chatStream: true` in `workspaceRevision` serve
`GET /api/desktop-workspace/tasks/:taskId/sessions/:sessionId/chat/events`.
The renderer opens a streaming Fetch request on the selected HTTP transport.
The request carries a bounded loading profile and the last applied cursor in
`Last-Event-ID`. The first event supplies the current state and either a
snapshot or the changes since that cursor. Subsequent events carry ordered
record replacements, text appends and changed state. SSE comments keep the
connection alive without reading the runtime or waking Angular. The existing
JSON read still serves adjacent history pages, archived chat and older desktop
clients. Older engines keep their current long-poll behavior.

Runtime and persisted session events wake the selected feeds. Provider
listeners are shared across feeds, and updates arriving during hydration or a
slow write are reconciled on the next projection. The backend retains bounded
fingerprint checkpoints for each feed and view. A new provider, saved-history
revision, expired cursor or gap in the live window returns a bounded authoritative
snapshot with history cursors. Transcript payloads are limited to 4 MiB per
frame, and backpressure prevents a slow network socket from growing a queue of
pending projections.

Snapshot and adjacent-page reads sample the runtime after reading history.
They reconcile the two sources in a single order before selecting page edges.
Shared IDs retain their live order, and saved entries supply the context before
and between them. When the runtime retires a turn before every observed row has
been saved, the feed carries its bounded tail through the handoff. A history
rewrite clears that tail. Both transports verify that the window supports an
append or update before emitting one, and snapshot when the ordering changes.

The portable HTTP client owns one live chat per app. Its incremental reader
bounds each frame and validates resource identity and the cursor chain.
It awaits store acceptance before reading another page and advancing the resume
cursor. On EOF or a stalled connection it reconnects with jittered backoff and
the applied cursor. Scope rotation, session navigation, visibility changes and
destruction release the watch. After backend identity changes, workspace
restoration verifies the selection before opening a new watch. Reconnects and
refreshes issue only reads.

Claude form elicitations with an explicit empty object schema advertise a
one-shot `question.decision` capability. The desktop sends an empty `answer`
for the current request ID. The runtime consumes that request once, and the
SDK's abort signal withdraws it from the feed. The approval card uses only
provider-supplied scope. Older engines can omit the decision capability.

### Editing a sent message

Engines mark editable saved user records with `editable: true`. The client reads
the bounded edit snapshot through `sessionChatPromptEdit`, checking the scope,
task, session and item identities.
The `edit-prompt` command sends revised text with the snapshot revision. The
engine validates that revision and preserves the original attachments and
context before asking the selected harness to rewind and submit. A changed
history boundary returns a conflict. History replacements publish
`historyRewrite` so readers on older pages can return to the live tail.
An interrupted write requires a fresh read before another send.

Agent runs appear in the task’s existing terminal list only on the agent-aware private desktop connection. The named terminal action bridge validates scoped approval, explicit sharing, and keyboard handoff. A scoped navigation hint or a validated terminal link can reveal the existing tab without starting a process. See the [terminal ownership and MCP contract](../apps/backend/src/user-terminal/agent/README.md).

Terminal service URLs use the named `taskTerminalOpenPort` and
`taskTerminalCopyPort` bridge operations. Both accept only a scoped
task/terminal/port, freshly verify the owned listener and use the window's
managed remote forward. Copy writes the validated URL through Electron's native
clipboard API and returns that URL without opening a browser. Browser clipboard
permissions remain denied; there is no general renderer clipboard API. The
display initially uses observed service metadata and updates to the resolved
local URL after either action. No listener is started just to render the row,
and neither action accepts an arbitrary URL from the renderer.

Session chat optionally advertises `sessionMentions: true`. Its existing send
action accepts up to eight distinct positive `sessionIds`. The client validates and
preserves only those IDs; the backend resolves them through the existing
conversation exporter before submitting, with bounded inline snapshots and no
renderer-supplied transcript/path. Snapshots remain in durable prompt history;
ordinary desktop message/queue projections hide the context blocks to keep the
rendered message readable. No new transport, unrestricted read or
automatic retry is introduced; omitted IDs preserve existing callers.
User transcript items may also contain bounded `mentions` (session ID/title
only) derived from saved prompt headers. The shared codec validates these optional fields;
older engines omit them. Snapshot contents and export paths remain outside this
metadata. Saved history and incremental item events use the same projection.

### Agent delegation in the selected chat

Session pages can include the caller, harness selection, a child state summary
and the bounded identities behind a combined stop-and-archive confirmation.
The existing session archive operation verifies those identities against current
work. Clients that omit them retain the original archive behavior.

The chat projection translates known native and Elevenex tool calls into
structured display metadata before deferring their evidence. Completed turns
carry a small launch index, and replies retain their position in saved activity.
Sender metadata is retained with prompts in harness history. The backend also
projects legacy delegation headers so the renderer consumes the same fields.
Reply handoffs are stored by exact transcript item and recipient.

`state.work.sessions` carries at most 16 live delegated sessions and 12 recent
outcomes alongside native work. A scalar activity cache, an indexed selection
and the selected chat's existing stream provide updates without hydrating child
transcripts. Decision changes wake the feed immediately. Tool activity is
coalesced across sessions and does not invalidate navigation pages. The client
validates the optional records, bounds and scoped session identities.
Recent native agent completion events can carry the runtime's reported model
and effort. Both fields are optional and the client applies the same limits as for
live work. The renderer uses a reported selection when available.

The desktop child inspector uses bounded provider pages with opaque continuations.
OpenCode 1 and 2 follow their native cursors. Claude Code reads its local child
transcript by record identity and uses SDK offsets when that file is unavailable.
Display pages inside an SDK block retain its offset as new messages arrive.
The existing unpaged provider API keeps its snapshot behavior. A child page may
include `reportedMessage` with up to 4,000 characters and a truncation flag when
the provider retained an outcome outside the available transcript.

Engines advertising `presetEditing` accept saved preset update, reorder,
delete and restore actions through `sessionChatCommand`. The desktop
validates each action and the deletion receipt. The engine checks the same
catalog revision used by default changes inside the settings transaction.
An automatic application of an edited preset also carries the expected chat
mix and catalog revision. Older engines retain the original preset controls.

Add backend operations as each desktop feature needs them. The product model
is **project → task → sessions**. A task owns its branch and workspace, and
conversations belong to that task. Repositories are resources within projects.

## Boundaries

Task setup issues retain their existing code vocabulary and may optionally
advertise `workspaceRecovery` (`prepare`, `restore-branch`, `new-workspace`). The
desktop validates this hint and sends only named recovery intents. The engine
validates each intent against the saved failure and resolves commits itself.
Older clients retain ordinary retry; older engines omit these recovery choices.
Workspace directory checks are limited to visible task pages, coalesce in-flight
filesystem reads and never enumerate Git history. Recovery preserves task/session
IDs and transcript locations while updating the assigned execution directory.
Missing directories do not release checkout ownership: allocation considers
durable path reservations, linked assignments and Git's missing registrations.
Branch reservations protect setup and clear when ready; path reservations remain
until lifecycle cleanup. Repository-scoped retries recheck locks, local edits,
background work and explicit recovery consent. They resume the latest branch
tip or registered detached revision, and remove only the task's own confirmed
missing registration without pruning unrelated worktrees.

### Renderer HTTP and native operations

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
                                 /api/client/v1/... (Nest)
                                 authenticate, authorize, dispatch
```

**Connection setup.** The desktop session owns the exact virtual origin
`https://backend.elevenex.invalid`. The app needs neither loopback port
wildcards nor an additional listening server. For each ready window scope,
main reads the native engine's `/api/info` and verifies the engine SHA.
Managed engines advertise `clientSessions: 1` to an authenticated desktop.
A verified remote forward reuses the positive advertisement from its existing
readiness check, saving a round trip before the first grant. The evidence
expires with the forward. Missing evidence still requires discovery.
A native-only POST to `/api/desktop-client/sessions` issues a 15-minute,
revocable session for that scope. A detached review receives only its own
task's review and changes reads plus info. Ordinary workspace clients can
perform privileged operations, including Git changes and prompting agents.
Treat origin isolation and renderer content sanitization as security boundaries.

**Requests.** The session router checks the initiator, main frame, owning
window, current scope and generic transport limits. A one-use request ID
correlates Chromium cancellation with the correct upstream stream. Electron
drops caller headers, attaches the private client session and scope, and selects
the local engine or authenticated SSH forward. The forward consumes its own
transport credential. The engine's native bootstrap secret never accompanies
client traffic. The backend checks the exact origin, credential lifetime,
scope, role, method and canonical resource before dispatch to Nest. It strips
credentials, marks the request and filters error bodies. No general proxy,
MCP, native viewer or admin endpoint is in the client namespace.
Desktop handles a confirmed task finish to retire the native browser.

For authenticated remote GET requests the desktop negotiates gzip. The engine
compresses eligible successful JSON responses of at least 2 KiB with fast zlib.
The desktop and renderer enforce byte budgets on decoded data. Renderer byte
counts measure the decoded payload. The chat stream compresses remote events
separately, flushing after each frame and heartbeat and resetting the compression
dictionary. The renderer enforces the 4 MiB limit after decoding. Local desktop
requests stay uncompressed.

**Lifecycle.** Reads share an in-flight bootstrap within their scope. Renewal
overlaps current requests and accounts for clock skew. New requests wait for
renewal if the remaining lifetime falls below a full long-write budget. Scope change, document
replacement, window closure and shutdown abort requests and trigger best-effort
revocation against the original endpoint. Server expiry bounds orphaned grants.
A failed probe, invalid version, failed grant or authorization rejection never
causes a retry through native credentials. Only a valid matching legacy engine
response without the capability selects the frozen compatibility policy.
After a transient discovery failure a later request can probe again after two
seconds. Concurrent callers share the probe. Invalid versions and authorization
errors stay pinned until the scope changes. A 401 for the current client session
stops renewal, invalidates the grant and discards any concurrent renewal. An
older response cannot invalidate a replacement session. A role-based 403
only rejects that operation.

**Compatibility.** Older engines, development backends and older Connect hosts
can still use the desktop compatibility route. It enforces the same task restriction for
detached review windows. The managed edge separates
browser traffic from legacy native calls and retains the existing callback,
document and MCP protocols. Non-browser legacy APIs retain their existing trust
assumptions. This is not a public Internet deployment. A future web host must
supply an authenticated same-origin entry point, origin policy and session
lifecycle. Never ship a native credential to JavaScript.

| Location | Responsibility |
| --- | --- |
| `packages/shared/src/index.ts` | Separate `BackendApi` and `ElevenexBridge` contracts |
| `packages/shared/src/backend-http` | Portable chat codecs shared with desktop drafts and review |
| `apps/renderer/src/app/backend/http` | Named requests, DTO mapping, retries of interrupted streams, deadlines, cancellation and coalescing |
| `apps/renderer/src/app/backend/backend-client.service.ts` | Ordered state subscription, transport selection and disposal |
| `apps/backend/src/client-access` | Session authority, HTTP policy, request identity and safe errors |
| `apps/desktop/src/backend-client/client-sessions.ts` | Bootstrap, renewal and revocation |
| `apps/desktop/src/backend-client/gateway*.ts` | Window isolation, credential injection and byte streaming |
| `apps/desktop/src/backend-client/legacy-routes.ts` | Frozen policy for older engines |

Machine lifecycle, SSH setup, native windows, local drafts, terminal ownership,
editor and browser integration, app viewers and artefact leases use the typed
preload. These resources have native ownership beyond a browser API call.

### Using the HTTP client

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

A remote JSON GET can retry once after a transport interruption or a 502, 503
or 504. The retry shares the original deadline, uses a fresh request ID, waits
300 to 749 ms with jitter and participates in a per-scope budget of four retries
per five seconds. Cancellation interrupts that wait. POST previews, writes,
invalid replies, rate limits and authorization failures are never retried by
the HTTP client. Chat streams resume separately from the last applied cursor.

The info probe uses 20 seconds, checks the expected
engine SHA and caps the response at 16 KiB. Expected errors use
`BackendResult<T>`. Feature stores reconcile uncertain writes against durable
state. Use fixed, safe messages for known HTTP conflicts.

Inspect individual requests in Chromium's Network panel. For timing and byte
counts without retaining URLs, attach a `PerformanceObserver` for `measure`
and filter by `elevenex.backend.http`. Each entry's detail contains a random
request ID, method, route template, HTTP status, bytes read, elapsed time and
transport outcome. Query strings, bodies and scope IDs are excluded. Entries
are cleared immediately after recording. Treat raw Network panel exports as
sensitive because they can include transcripts and file names.

## Connected workspace

The workspace probes `workspaceRevision(scope)` before its first resource load.
The reply advertises protocol version 1 and a monotonic navigation revision.
An unsupported/older engine produces an explicit update message. Projects,
tasks and sessions use bounded keyset pages; repositories, branch search and
one-directory folder suggestions have separate bounds. Project appearance and
task stages live in a desktop metadata table separate from task preparation
state.

The workspace owns navigation state and preparation polling. Conversation and
git state have separate owners for the selected resource. Background updates
use bounded reads and revision reconciliation, with visibility, stale-selection
and cleanup guards. Git commits support explicit messages or generating one from a frozen selection; push never forces, and sync
only fast-forwards. Close reads authoritative session/process counts and calls
the existing task lifecycle. Interrupted mutations return `outcome-unknown` and
are reconciled before another attempt; prompts are never automatically replayed.

Sidebar session activity uses the backend's existing in-memory hook snapshots
and a bounded scalar provider-event cache. It does not hydrate runtimes, request
model catalogs or read history for unselected sessions. Only semantic activity
changes invalidate navigation; streamed text and tool progress do not reload
the sidebar. Engines advertising `revisionWait` support a cancellable revision
wait through the existing per-window HTTP transport. It wakes on changes or after
25 seconds, uses a pre-read cursor to avoid missed updates, and never replays
mutations. Hidden windows cancel the wait; visibility resumes reconciliation.
Older engines keep five-second revision polling. Disconnects back off, and failed
reconciliation retains its cursor for retry. Session pages supply authoritative
activity for the visible window; live rows update before unrelated archive reads.

Harness metadata reads use provider-owned caches. Codex shares pushed quota
snapshots across OAuth sessions and coalesces fallback reads. Claude keeps
subscription reads scoped to its native process because project credentials can
differ. Optional Claude and Codex quota reads back off on failures. Pi reuses
its live CLI's model list and selected-model capabilities across turns.
OpenCode chat reads reuse the global catalog between refreshes, while dedicated
authentication reads can check sooner. Antigravity keeps its last model options
visible during discovery failures and backs off automatic probes. Explicit
model reloads still request fresh discovery.

Activity normalization covers Claude (native and terminal), Codex, Pi and both
OpenCode versions. Explicit decisions take precedence over work, errors over a
stale interrupt flag, and independent background work remains running. Terminal
Claude hooks publish activity before metadata persistence and clear provisional
activity if persistence fails. Tool/elicitation results resume work; task and
subagent completion do not complete the main turn. `StopFailure` publishes an
optional failure flag while retaining the legacy three-value activity protocol.

Browser uses narrow task-owned local guest and remote streaming adapters; see the
[production browser guide](../apps/renderer/src/app/task-browser/README.md) for
its mailbox, forwarding, ownership, bounded resources and conservative privacy
policy. Terminal connects real user-owned task PTYs through the scoped bridge; its ownership is described below. Selected sessions compose the
[connected chat adapter](../apps/renderer/src/app/session-chat/README.md) with
bounded history, streamed work, decisions and draft recovery. See the
[workspace guide](../apps/renderer/src/app/workspace/README.md)
for the supported actions, limits and ownership.

Failed-task DTOs may include optional bounded `setupIssue` display data.
`workspaceRetryTask(scope, taskId, recovery?, savedCommit?)` retains existing two-argument
calls and supports named `use-existing`, `snapshot`, `restore-branch`, `new-workspace`
and `use-saved-ref` choices. For the last choice, if the engine supplies a
`savedCommit` with the offer, the renderer returns that exact ID. The client checks
the full Git object ID and the engine compares it with the current failed
setup before accepting the retry. Older engines omit the field. Older clients
may still send `exceed-worktree-limit`. The client
validates scope and reply/task identity. Backend recovery reads the saved
failed task and delegates to the existing consent/checkout rules; raw errors,
configuration, caller-chosen paths and arbitrary setup patches stay outside this
operation. Uncertain setup writes require durable reconciliation.
Worktree allocation has no per-repository count cap. Tasks saved with a quota
failure can retry normally, and the named recovery remains accepted for older
clients. The legacy settings and quota replies report `0` for unlimited.
Legacy limit settings and confirmation fields are accepted for compatibility
and have no effect on allocation.

Session rows may include `canDelete`, an optional engine-owned eligibility flag.
The named `workspaceDeleteSession(scope, {taskId, sessionId})` permanently removes
only unstarted sessions in a ready active task. The backend rechecks lifecycle,
provider identities, completion and live activity without yielding before claiming
the row. The deletion lifecycle releases prewarmed runtimes and processes. Cleanup
failure restores the unused row for retry. Children return to task level. The
desktop falls back to its archive action when an older engine omits the flag.

## Adding a frontend feature

1. Define the smallest named method on the appropriate HTTP interface and
   reuse the existing Nest route where possible. Keep older engines compatible.
2. Implement the method in the corresponding renderer HTTP module. Validate
   inputs, use bounded queries and bodies, and map validated replies into
   shared DTOs. Include all result-shaping inputs in a read key. Mark writes
   explicitly and give long operations an appropriate deadline.
3. Admit the method, resource and minimum role in the Nest client policy.
   Review the Nest authorization boundary and payload limits. Test allowed and denied requests.
   Keep the desktop legacy policy frozen. Never forward a renderer-supplied
   destination, credential or arbitrary header.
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

Directory children, file search, branch search, commit history and transcripts
need bounded queries with stable ordering. Prefer backend cursor/keyset
pagination to fetching everything and filtering in Angular. Use incremental
transcript windows and cursors rather than sending an entire conversation again.
Watch only visible/selected resources and relevant ancestors. Unrelated commits
must not rescan the file tree or reload every branch/history page.

Live adapters stay in main, speaking the backend's actual protocol
(currently raw WebSocket for several domains and Socket.IO for others). A native
WebSocket client cannot impersonate Socket.IO. Add a protocol dependency only
under the repository's dependency policy when a concrete feature needs it.
Expose typed domain watch/unwatch operations and bounded event batches over IPC,
with window/scope/resource ownership and no Electron event objects.

Subscribe before reading a snapshot. Where backend events have no replay cursor,
buffer bounded invalidations during that read and reconcile the affected visible
pages afterward; do not pretend there is a lossless log. As event requirements
grow, add monotonic sequence/cursor and bounded replay support to the backend.
Coalesce noisy file/commit invalidations, cap buffers and define backpressure.
If a buffer overflows or a cursor expires, explicitly reconcile the affected
resource window rather than silently dropping changes or loading all history.
Distinguish replaceable status from ordered agent/token/terminal output.

On reconnect, generation/instance changes invalidate old work. Reconcile selected
resources and consumed cursors before restoring watches. Never recreate a task,
replay a command or resubmit an agent prompt because a connection recovered.

## Mutations and backend evolution

Confirmed desktop project deletion finishes open tasks through the existing task
lifecycle, with stop approval, in bounded pages and sequential cleanup. It also
strictly stops legacy/default-workspace and already archived sessions before
deleting project metadata. Dirty and external checkouts remain on disk. Cleanup
failures keep project history for retry; concurrent task creation is checked
again in the final delete transaction. Duplicate in-flight deletion requests for
one project share the same backend operation. The desktop gives cleanup a
three-minute deadline and retains unknown-outcome reconciliation on interruption.
The MCP project-delete contract uses its own defaults and guards.

Reads may gain bounded retry only for classified transient errors while their
scope is still current. Mutations need an explicit domain policy. If transport
fails after dispatch, the outcome can be **unknown**: query durable state before
offering a retry. Use request IDs and backend deduplication for retryable creates
(task creation already has a `requestId`); do not infer that other operations are
idempotent. A stale-scope result rejects applying the reply, but cannot undo a
mutation already accepted by the old backend. Cancellation has the same limit.
When adding mutations, define an operation-specific outcome for uncertain
completion so feature UI can offer reconciliation. The initial read error codes
alone do not establish whether a dispatched write was accepted.

**Agents are authorized to change the backend as part of implementing frontend
features.** Improve or optimize existing behavior, add endpoints/events/features,
and adjust internal architecture when that improves performance, correctness,
or alignment with the intended product. The backend is not a frozen constraint.
Prefer fixing a backend limitation to adding repeated client workarounds.

The legacy frontend in `apps/frontend` and its Electron shell in
`apps/electron` are slated for removal. Agents are authorized to break or
remove backend contracts used exclusively by those apps as part of the
requested work.

Preserve backward compatibility for supported `apps/desktop` releases, remote
runtimes and API/MCP consumers. Prefer additive optional fields, bounded
endpoints, explicit capabilities and staged migrations. Preserve the defaults,
response shapes and semantics those consumers rely on. Check optional protocol
support through the relevant capability. The `/api/info` SHA identifies the
backend build.

**Ask the developer before breaking a supported contract**, unless that break
is already authorized. State the concrete benefit, affected callers, migration
plan and compatible alternative. Do independent compatible work while awaiting
the decision. Use the existing Drizzle workflow and preserve user data through
migrations.

## Validation and current limits

Session navigation derives inactive historical activity from persisted lifecycle,
completion markers and native conversation IDs. A previously used conversation
without a completion timestamp is Done, while an unused session is Queued.
Explicit live provider states still take priority. The shared provider inference
also repairs legacy default-harness mismatches in navigation replies. Quiet idle
snapshots are omitted from the bounded live cache so they cannot evict active
work; lifecycle changes and authoritative idle hooks release stale live entries.
These reads do not hydrate runtimes, read histories or backfill timestamps.
Codex and Pi persist successful completion markers after final transcript/change
evidence is available. Interrupted, failed and invalidated turns do not create
unseen replies, and marker-storage failures never replay agent work.

Chat state optionally supplies `unseenCompletionAt` (an ISO completion version).
Its presence advertises support for the additive `mark-seen` chat command.
The client validates both forms; the backend checks task/session membership and clears
only a still-unseen matching completion in one conditional database update.
Legacy `mark-reviewed` callers retain unconditional behavior. Repeated or stale
acknowledgments are harmless and do not emit navigation invalidations. A successful
change invalidates bounded sidebar windows and wakes selected chat feeds across
windows, without reloading transcript history. New completions also invalidate
the feed's history version so persisted final output is included.

Session chat optionally includes bounded `planUsage` on its existing state
reply. The backend projects subscription-only Codex/Claude OAuth snapshots;
the client validates the provider identity, status, dates, up to eight unique windows
and finite remaining percentages before forwarding them. Older engines can omit
the field. Existing feed invalidations carry allowance changes without replaying
prompts or reloading transcript history. This is a display capability; it does
not implement scheduled sending or automatic pause/resume.

Run `pnpm desktop:lint`, `pnpm desktop:test`, and `pnpm desktop:build` from the
root. Tests include real loopback HTTP, malformed/oversized responses, deadlines,
coalescing, lifecycle invalidation, remote capability routing, trusted IPC and
Angular subscription cleanup/races. Negative contract assertions also run through
`tsc`. Use `apps/desktop/test/electron-smoke.cjs` with the installed Electron for
real sandboxed preload/protocol verification; it uses disposable fixture assets
and a backend, and does not certify a packaged app or a published remote runtime.

The product renderer uses the supplied design system and the connected workspace
slice above. See the
[desktop README](../apps/desktop/README.md),
[remote ownership/recovery guide](../apps/desktop/REMOTE_DEVELOPMENT.md) and
[capture guide](../scripts/desktop-capture/README.md) when extending it.

The commit-panel slice adds an optional `commitPanel: true` capability to the
workspace revision probe, a named `workspaceCommitPreview` HTTP operation and
optional selection/revision/push fields on the existing commit action. Existing
explicit-message calls retain their defaults. Preview uses a read-only POST for
bounded exception lists, coalesces identical requests, and returns at most 100
file rows, 20 running-session names and scalar totals. Filtering searches every
changed file on the backend. A task-owned 4 MiB metadata cache reuses unchanged
snapshots across filters/pages; its lifetime ends with the backend service.

Desktop commits with a blank message use the same provider preference as session
startup: explicit configured defaults take priority, otherwise the last-used
provider is selected. Model selection remains with the text-generation service's
provider defaults. Manual messages require no provider. Direct Git API/MCP callers
continue to supply their own provider for generation. Provider failures are not
retried automatically or replaced with heuristic messages; malformed AI output
can be corrected within a limit of three generation attempts. Staged diff context
is read as a bounded prefix with a deadline, without external diff drivers or
text conversion.

Commit exceptions are bounded to 1,000 paths / 64 KiB per list, and match only
server-observed changed paths. Likely secret paths require explicit inclusion.
The commit revision includes HEAD, changed paths and staged blob IDs/modes.
Ordinary index stat/cache refreshes do not invalidate a reviewed selection.
Existing files may continue changing before submission; their contents are frozen
when Commit is pressed. Preview caches also key on the worktree fingerprint. The backend
captures a private index before generating a message, checks concurrent branch
and index changes before publication, and holds the real index lock only through
commit/publication. Excluded staged entries remain staged; later working edits
remain uncommitted. Temporary files and owned locks are released on success and
failure. Failures after a saved commit retain an unknown outcome for reconciliation.
The Git status reply may additionally supply an optional `changesRevision`: a
64-character opaque digest of the local HEAD/index/worktree versions already
collected by Git status. Remote tracking changes do not invalidate it. Main
validates it; older engines omit it. The selected renderer uses this token to
skip unchanged background commit previews and retains one bounded default page.
Recent pages are reused for five seconds, with expired reads coalesced and the
existing submission revision guard unchanged. A background working-edit update
invalidates the cache without cancelling an independently checked panel window.
Task/scope changes and mutations still reject old file reads. Switching sessions
inside the same task retains its pending Git operation and panel provider.
This token is a cache validator,
not a replacement for commit authorization or the frozen-index revision.
Known commit conflicts carry allowlisted codes for moved selections, unresolved
conflicts, index contention, message-generation failure, selections that leave no
staged changes, Git rejection and a saved commit whose push failed. The client maps
these to fixed recovery instructions. Raw provider and hook output stays private.
Saved-commit reconciliation failures retain the unknown-outcome policy.
Snapshot Git operations preserve the augmented workspace environment so hooks
use the configured tools. Snapshot staging and reconciliation batch paths
within the Git command-line budget, including on Windows.
The existing git status operation may carry an optional commit phase; the feature
polls it only during its pending commit, with selection/epoch/cleanup guards.


The optional `sessionArchiveHistory: true` revision capability adds independent
archived-history browsing through `workspaceSessions` with `state: 'archived'`.
`state: 'normal'` explicitly requests nonarchived sessions; omitting state retains
existing active-task and closed-task semantics. Ordering, bounds and keyset
cursors apply separately to each lifecycle window. The client validates the state and
reply lifecycle/task identity. The renderer loads archived windows lazily, keeps
them separate from normal-session activity and pagination, and reuses the named
restore operation without requiring an Undo notification. No additional channel,
generic transport, migration or unbounded history response is introduced.

The chat media slice adds optional attachment references to transcript items and
`sessionChatMedia(scope, { taskId, sessionId, itemId, mediaId, requestId })`.
HTTP requests carry references instead of filesystem paths. The backend rechecks session
membership and confines referenced raster files to the task or Codex's generated
image directory. The client validates matching identities and bounded raster data URLs;
transport and cancellation use the existing window lease. Image bytes are fetched
separately from bounded transcript pages, with no renderer networking or CSP change.

## Disconnected workspace recovery

The renderer retains same-machine display state while scope-bound operations
remain invalid. It reconciles bounded durable windows before rebinding resource
IDs, and only never-dispatched local writing leaves its bounded outboxes. Main journals waiting writing through two named,
trusted-window operations, independent of backend readiness. A configuration
identity rejects stale saves after SSH destination changes. It writes a private
`remote-settings.json.waiting-writing.json` sidecar so earlier desktop releases
retain their unchanged settings format. A durable sending claim precedes
dispatch; relaunch restores such claims as unknown. No renderer storage or
credential persistence is introduced.
Dispatched prompts and mutations never replay on connection recovery. Desktop
chat sends carry an optional delivery UUID. The backend reserves it with an
input fingerprint in the existing prompt receipt ledger, scoped to the session
and namespaced away from agent requests. Tracked providers cross an atomic
dispatch fence at their handoff boundary. Restart converts an interrupted
preparation into a definite failure and keeps crossed fences without a
receipt unresolved. The new preparation value uses the existing SQLite text
column. Legacy commands with no delivery UUID keep their prior behavior.
Acceptance never waits for a reply, because a turn can outlast the send request:
Codex records it from its matching native turn-start response. Claude receives
the prompt only after the CLI has initialized, and matches the CLI's
`command_lifecycle` event to the exact message UUID. CLIs without that event
confirm through the native user replay or result. OpenCode confirms from V2
admission or the first new native message in the idle session. Antigravity's ACP
has no prompt acknowledgement, so a prompt is accepted once it is saved in the
conversation and written to the agent. Pi uses its runtime's prompt
acknowledgement. Queue acknowledgement denotes acceptance into the engine's
volatile queue. It is not durable queue execution across an engine restart.

An acceptance always settles the receipt as accepted, even if a provider skipped
the fence. A harness that fails before the fence, or answers a dispatched prompt
with a definite refusal (`onRejected`), settles it as failed. Refusals carry a
`chat_*` code that the client maps to fixed text.

A finished turn releases its session before its worktree changes are rendered.
Rendering can take minutes in a large checkout. The capture freezes the turn's
end state first, and the next turn takes its starting state after that, so
neither includes the other's edits. If the marker is ready only after a newer
turn has started, it reloads saved history instead of joining the live output.

Stop pauses messages that were already queued, and automatic ones that arrive
while the turn is stopping. A message the user sends after pressing Stop runs
once the stop is confirmed. A queued message that never crossed the fence
returns to a paused queue. A failed turn also pauses its queue, so the chat can
offer Resume.

`sessionChatDelivery` is a named, cancellable read scoped to the current
window, task, session and delivery UUID. The backend checks session membership
and reads one indexed row. A live feed can hint at a settled ID, including after
foreground polling ends. The client verifies the outcome with an indexed read.
A live pending receipt stays distinct from an unresolved outcome. Older engines
can accept the original send contract and return 404 on the receipt route.
A missing row can also follow a restored or replaced ledger. Neither missing
records nor transcript text establish that another dispatch would be safe.
A remote handoff can take effect before the engine commits acceptance.
The current providers do not share a durable, restart-queryable idempotency
contract for that interval. Only an exact receipt settles it automatically.
The desktop also drops an unresolved saved copy once the same text appears in
the conversation. That only removes a redundant copy; it is not a receipt and
never causes a send.
Direct drafts and outbox entries retain the submitted identity separately
from later writing. Unknown requests stay outside the dispatchable queue.
New backend `taskRequests: true` capability adds `workspaceTaskRequest(scope,
{repoId, requestId})`, mapped to GET `desktop-workspace/task-requests`. The client checks
the trusted sender, current scope, bounded request ID, repository ID and response
ownership. The backend uses the existing unique task-request index, returning a
single task or null without performing setup. Older engines omit the capability.

Automatic SSH retries stop after ten minutes of transient outage. Wake and
bounded main-owned network-interface/online-state observation resume that stop;
authentication and host-trust failures always require a person. A sign-in
that expires after the server accepted a key is an authentication failure, not
a transient outage: it usually waits on a confirmation outside the app. Existing
main-owned transport credentials, CSP and the named bridge remain unchanged.

Remote Browser viewer routes require the managed private IPC transport and a
rotated exclusive viewer lease; they are unavailable on the legacy TCP API. Main
owns credentials, frame transport and narrowly typed input. The renderer does
not fetch remote frames or expose pixels to MCP. Disconnect invalidates driver
generations and queued work; metadata reconciliation never replays an action.
See [the browser host](../apps/backend/src/desktop-browser/README.md).
## User terminal slice

Terminal replies optionally carry `portDiscovery` and at most 16 `services`.
New engines discover actual process-owned TCP listeners using bounded,
demand-driven OS snapshots shared across windows/tasks. Output URLs only refine
protocol/path hints; they never establish a listener. The primary `port` and
`protocol` fields remain compatible. Main validates loopback addresses and
canonical paths, and rechecks the selected generation/port through the additive
bounded `GET terminals/:id/service` before browser opening. Older engines retain
their existing handoff. No new IPC operation, network permission or generic
renderer request is introduced. See the
[collector ownership and platform limits](../apps/backend/src/user-terminal/ports/README.md).

Shell integration is optional. New engines advertise `shellIntegrationControl`
on terminal lists and accept an optional boolean `shellIntegration` on creation;
omitting it preserves existing defaults. Per-terminal state is an optional,
runtime-validated enum. Main strips unknown fields and older replies remain
valid. The renderer exposes a plain-shell launch only with the capability.
PTY output, input, geometry, script execution and ownership do not depend on
tracking. See the [adapter boundary and runtime assets](../apps/backend/src/user-terminal/shell-integration/README.md).

Terminal replies may also carry optional `activityTitle` display metadata. The
backend owns command/title lifecycle and saved-name precedence; main bounds and
validates the label, and the renderer updates the existing keyed tab. Standard
OSC titles never authorize execution, service discovery or navigation. Existing
`title` and older consumers retain their original semantics. No new read, mutation
or polling lifetime is introduced for labels.

Rich command metadata uses the optional `commandTracking` capability and the
named `task-terminal:commands` read. Generation/after-ID pages return at most 20
immutable completions and a separate current record; main validates identities,
ordering, bounds and nullability. Retention is process-owned (200 records/128 Ki
text units) and read/reconnect never executes input. Output pages may include
bounded authenticated command-start offsets for local xterm navigation. The
optional observed `currentCwd` is display-only; existing `cwd` keeps its original
launch-workspace semantics. Older engines may omit all of these additions.

The additive `task-terminal:*` bridge preserves bounded HTTP lifecycle/history
operations and capability-selects the ordered `/desktop-terminal/v1` stream.
Named attach/detach, write, resize, focus and acknowledge operations bind a main-owned
WebSocket to the existing per-window backend lease. Renderer events contain only
validated domain packets. Credits span the socket and Electron IPC and are returned
after xterm consumes output. Input is pipelined and never replayed. Scope/document
changes abort both bounded reads and live leases.

Runtime assembly currently reads the edge proxy allowlist from
`apps/frontend/proxy.conf.json`. The shipped allowlist must expose the
`/desktop-terminal` WebSocket prefix, including `/desktop-terminal/v1`.
Rebuild and install the backend runtime to update this allowlist.
Unpackaged desktop launches log bounded WebSocket errors and close codes/reasons
in main's console, with private capability values redacted. These diagnostics
do not enter renderer events or change the no-replay input contract.
Protocol rejection logs use fixed reason codes for packet parsing, delivery,
cursor/generation, snapshot and input-ack validation, with handshake/stream phase;
raw rejected packets and parser errors are never logged. Valid server `closed`
packets also produce bounded, capability-redacted diagnostics.

The PTY manager owns an isolated headless screen worker. Expired cursors restore a
bounded checkpoint instead of treating an arbitrary output tail as complete screen
state. Terminal-generated replies have one server owner, and replay cannot send
historical replies. Main/renderer reject stale identities, process generations,
cursor discontinuities and oversized packets. Older engines retain their HTTP
contract. Per-machine shell/prediction preferences use narrow typed methods and
private desktop storage. See [stream ownership and budgets](../apps/backend/src/user-terminal/stream/README.md)
and [renderer behavior and prediction limits](../apps/renderer/src/app/task-terminal/README.md).

Main stamps terminal creation with an opaque app-launch owner, shared across
windows and absent from renderer arguments. App quit and last-window close send
owner-scoped cleanup before releasing engines/transports; remote cleanup is best
effort when disconnected. Desktop rows are distinct from durable legacy rows and
expire on engine shutdown/startup. Existing clients may omit the owner and retain
engine-lifetime desktop shells. Cleanup waits for pending launches and strict PTY
termination; opening an empty Terminal pane creates a fresh shell through the
existing explicit opening flow. There is no shutdown channel in the preload.

The optional `sessionNestingOrder: true` workspace capability enables
`workspaceSessions` child queries with `childOrder: 'nested'`. This mode orders
by the persisted per-group nesting rank, then session ID. Successful moves append
at the end; repeated moves to the same parent preserve order. Migrated children
have rank zero and retain their ID order. A `(rank, ID)` keyset cursor remains
usable after the cursor row is removed. Pages stay bounded to 100; the renderer
keeps a 20-child window and reloads its latest page after a confirmed move.
Omitting the option preserves existing flat/root/child ordering and numeric
cursors. Main validates the opt-in mode and its bounded cursor without changing
other resource pagination. Older engines keep the group highlight and keyboard
moves; the renderer withholds the dock's append-position promise.

The optional `browserElements` chat capability advertises native-image element references. Browser state optionally supplies `elementSnapshots: 1` and `capturePending`; older engines remain usable. Explicit human captures cross the existing task-owned browser boundary as bounded raster snapshots, then the existing scoped upload/send pipeline. A versioned prompt envelope associates each stable reference with its exact attachment filename and one-based native image input. See [the visual-element contract](browser-element-mentions.md) for lifetime, stale-document and recovery behavior.

### Reply change review

Turn capture lives in the backend, with one advisory filesystem observer per
canonical checkout. A read-only Git inventory and file preimages establish the
starting state. A second inventory and targeted content reads compare net worktree
versions, including new untracked files and changes committed during the turn.
When the checkout's recent HEAD reflog identifies a rebase within the capture
window, turn and shell comparisons omit the revision switch and commit replay.
Dirty paths and commits made before or after the rebase remain candidates for
review. Edits after the rebase use the rebased content as their preimage on
paths without earlier edits. If the reflog cannot establish the rebase
boundaries, capture uses the ordinary endpoint comparison.
The implementation leaves the real index, branches, refs and Git objects alone.
The workspace Git Changes panel continues to read the checkout directly, including
edits from outside the active session. Observed writes coalesce cache
invalidations while the configured refresh still catches external edits when
there is no active observer.

Codex app-server contributes completed `fileChange` deltas after thread and turn
matching. Claude's SDK hooks contribute successful editor receipts and native
`bashEditDiff` observations. Pi edit receipts and OpenCode edit or patch receipts
contribute native diffs when available. All four harnesses use tool lifecycle
events for bounded observations. Known editor paths are sampled individually.
Shell windows compare known dirty paths and paths reported by the observer.
Postimages are captured before Git preimage lookup or diff rendering. Matching
provider and observed editor diffs appear once. Differing observations for the
same shell call and file keep both versions with their sources labeled.

The turn comparison covers incomplete windows, tools without lifecycle events,
and older engines with sparse events. Overlapping sessions can share net and
tool observations while completed provider receipts retain their tool identity.

Captures save bounded inline patches and compact summaries. Desktop transcript
windows load summaries, and the authorized reply review hydrates one capture on
demand. Paths, lines, command preimages, observer journals and Git output are
bounded. Binary and oversized files may have metadata only. Ignored directory
preimages, background commands and missed filesystem notifications can limit
command review. A rename in net review is represented by the paths that were
removed and added; an explicit Codex move also retains its source and destination
in provider review.


### Task app viewers

Managed hosts advertise `taskApps` in the workspace revision. The visible window consumes bounded launch hints through the existing revision wait, scoped to the current machine, task and conversation. Named desktop operations own approval, output, subscriptions and input. The private SSH app route negotiates binary media framing and keeps each viewer's display receipts independent. See [task apps](task-apps.md) for the launch and host contracts.
