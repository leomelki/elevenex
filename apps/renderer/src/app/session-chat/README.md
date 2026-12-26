# Connected session chat

`SessionChatComponent` is the production adapter for a selected
`{ scopeId, taskId, sessionId }`. It composes the conversation family's public
components; those components remain independent of the bridge and providers.
`MachineWorkspace` provides the chat client and drafts at workspace lifetime,
so nested/preview backend scopes resolve consistently.

`workspaceUnavailable` keeps a saved conversation readable while its task needs
workspace recovery. The owner supplies it separately from `archived`; it blocks
commands and the composer without suggesting the conversation was archived.
Changing it preserves the draft and reopens live updates once setup completes.

## Skills and slash commands

Type `/` at the start of the composer to list available skills and commands
from the session's active harness. Selecting a result inserts its native
invocation into the draft. The draft keeps that text through edits, reconnects
and queued delivery. The picker reads on open and cancels pending requests
on close or when the session, machine, or harness changes.

The engine resolves discovery against the session checkout. Codex uses
`skills/list` and resolves the native skill attachment when sending. Claude
Code uses SDK command discovery with a local fallback. Pi uses
`get_commands`, with a temporary no-session probe for a cold runtime.
OpenCode uses its native command list and attaches V2 skills to prompts with
arguments or files. During an active turn OpenCode slash invocations stay queued
so the native command or skill can run on the next turn. Ordinary text remains
steerable. Antigravity uses the ACP command announcements, which
present skills and commands in the same list. The engine omits skill paths from
discovery responses. Engines that predate discovery can still send typed invocations.

## Agent work

Session tool calls and native launches carry bounded operation metadata alongside
their ordinary evidence references. The transcript adapter preserves launch
identity across retries, places quoted replies at their receipt positions and
projects one board for the agents started during a turn. Collapsed completed
turns use a compact agent index for their outcome chips. Opening saved activity
still uses the existing bounded timeline reader.

The selected feed supplies live status, recent outcomes, and pending decisions.
Agent surfaces share the same data, so a parent shows a child's request above
the composer and in Activity. Opening the request navigates to the child and
focuses the decision in its transcript. An assignment or returned reply links
back to the caller. The workspace resolves links outside the current outline by
scoped session identity and restores the origin when it is present in the
retained parent window.

### Messages from other agents

A person's prompt or an agent assignment starts a turn. A session message
or delegation update starts a turn when the provider dispatches it as a new
run (`sender.startsTurn`). The disclosure in the prompt lane shows the
sender and a preview. Expand it to read the message and open the sender's
conversation. Live steering and older messages without a recorded boundary
stay in the current turn.
`startsChatTurn` in `session-chat-turn-boundary.ts` is the renderer's only
turn boundary; the engine's `desktop-chat-turn-boundary.ts` applies the same
rule to compact turns, history windows, change spans and `activePromptId`.

A same-turn message is a quoted event in the timeline.
It reads **X sent a message**, **X finished**, **X failed** or **X needs you**
for each child in a delegation update, with the reply in place and an action to
open that session. When a wait receipt and an automatic completion report the
same assignment in a turn, the timeline keeps one row at the first receipt.
It keeps the fuller compatible excerpt, the original reply link, and any change
evidence. The board shows the status and actions when the timeline shows the
collected reply. Matching requires an assignment ID from the engine.
Harness subagent messages use the same presentation. Engines
attach `notice.inbound` (sender name, verified `agentId`, delivery and
`withheld`) to Codex and Claude Code agent notices, and the projection names the
sender after its launch card, with the card's model and inspector. A Codex
message whose body is encrypted names its sender and says the text isn't
available. Older engines without `inbound` keep the plain notice row. The folded activity counts these as events, like a harness
subagent's handback notice. When the turn resumes after its reply, **Worked
for** continues from the time already worked; the wait before the message is
not counted. A resumed turn combines the change captures of each provider run
in its outcome and Review. Engines that saved such a message as its own compact
turn still render it as a separate turn with the sender above its message.

Claude Code, Codex, Pi, OpenCode and Antigravity share the delegation presentation. The
backend projects the harness's actual receipt format and uses native
inspection only where the harness supports it. OpenCode tasks can become
inspectable from their running metadata and retain their identity when resumed.
Its background result notification updates the agent outcome without appearing
as a human prompt. The parent sees the returned text when OpenCode delivers
the notification, including when that delivery starts a follow-up turn after
the parent first went idle.
Pi uses Elevenex sessions for delegation. Antigravity shows native workers as
read-only batches under the interactive parent conversation.

Native subagents and delegated sessions share the board and Open action.
"In this turn" identifies harness subagents. "Session" identifies delegated
conversations, with "other task" when applicable. Session cards also offer
Open, Open to answer or Open to retry. Both kinds offer Stop when the selected
runtime reports that the child can be stopped. Activity also offers backgrounding
where the harness supports it.
Native outcome chips open the agent conversation. Delegated outcomes can
open a quick inspector. A waiting session's chip shows **Answer**
and opens the session at its pending decision. Folded activity counts each
agent on the board separately from ordinary tool calls.
For a forked Codex worker, the native history-start ordinal identifies where
the child's own transcript begins. A spawn call and its matching lifecycle
record share one card. Assignments whose saved bodies are encrypted keep
their sender and recipient; the inspector explains why the text is unavailable.
Codex collaboration messages show the child name and readable payload as a
separate activity row. Provider failure and stop envelopes set the card's
outcome, and a duplicate saved record with an encrypted body cannot overwrite
a readable copy. Claude peer handbacks show the report without its transport
marker and link to a child when the runtime can resolve its ID or launch name.
Claude Code cards use the child’s resolved model and returned text when the
receipt supplies them. A successful Claude session turn records a durable
completion, so an asynchronously delegated child can wake its parent. The chat
shows the child’s status and reply excerpt from that notification.
Pi keeps one identity for streamed and saved assistant messages. On versions
that report settlement after retries, Elevenex waits for settlement before
reporting the outcome. A provider rejection appears as a failed turn.
Codex `send_input`/`resume_agent` and `close_agent`/`interrupt_agent` arrive as
`message`/`stop` operations with `agents` and no `sessions`. A message stays
in the thread, and a close sets the card to Stopped unless a later message
resumes the agent. Antigravity launch receipts only confirm dispatch, so the
card shows the reported lifecycle. System rows can return
outcomes as `nativeTask` status rows or as `agentMessage` results with
`senderId`. A typed notice or handback that carries the agent's output stays
in the expanded timeline beside its card. Status updates also appear on the
card. Folded turns retain up to sixteen agents and fold evicted wait and stop
receipts into their launch cards. Claude Code messages and stops addressed to a
verified child ID or unique launch name update the same timeline.

Native agents open in the main conversation area, with a breadcrumb back to
the parent and a Native subagent label. The workspace adds them beneath the
owning session as its live activity or saved turns are loaded. It keeps a
bounded list for previously opened parents within the current backend scope.
Native rows are read-only conversation targets. Session mentions, drag,
archive and restore use durable Elevenex session IDs.

`SessionAgent` pages a native transcript through the scoped agent read. The
same reader UI can inspect a delegated session in a modal through the bounded
`SessionChatClient.read`. A visible transcript refreshes the newest page of a
live child every five seconds. Reading scrollback, disconnecting, or leaving
the transcript pauses these reads. The native view links back to a pending
decision in its parent. The delegated inspector offers Open session, Open to
answer and Open to retry. Its sibling shortcuts and Escape work within the
dialog. Both views label excerpts and partial provider history, and show
agent failure separately from transcript load errors.

The preview's connected workspace fixture exercises this flow through
`scripts/desktop-capture/scenarios/session-delegation.mjs` and, for native
agents, `scripts/desktop-capture/scenarios/subagent-inspection.mjs`.

The pencil on a saved prompt opens an editor with the original text, the
impact on later turns, and an indication of any retained context. Escape
cancels the edit. Control or Command plus Enter resends the revision.
The current composer draft stays available throughout. Edits require a
reachable engine and an idle conversation with an empty queue. If delivery
is uncertain, the adapter refreshes the conversation and keeps the editor
text available to copy. If another turn changed the edit boundary, refreshing
the edit details updates the affected-message count and keeps the revised text.
The editor grows with the draft up to a viewport-relative limit, then scrolls
within the text field. The shared modal and height transitions preserve focus
as content arrives. The primary action stays mounted through resend and
conflict recovery, with reduced motion honored throughout.

Unseen completions use the optional `state.unseenCompletionAt` version. After
latest content renders at the end of the conversation in a focused, visible,
active window, the owner sends `mark-seen` through the chat command API.
Inert/hidden chat ancestors, older history and background windows keep the marker.
The component releases its focus/visibility listeners and ancestor observer on
destruction. No notification, approval or file-review action is required.
The store coalesces acknowledgments and rejects replies for an old scope,
selection or completion. Failed writes retain the marker; they never enter the
prompt outbox. Older engines omit the field and receive no new command.

The connected owner can supply a `creation: StartingSession` before a saved
`selection` exists. The same chat/composer stays mounted through confirmation;
`creationKey` retains UI identity and autofocus even if confirmation arrives before
the first paint. `SessionChatStore.openDraft` permits typing but dispatches no
reads, uploads, settings or prompts for a local draft. Confirmation adopts its
signals into `SessionChatDrafts` before opening the real session. Initial hydration
keeps the welcome visible and sending disabled. Eligible fresh sessions show
the preset picker as soon as the engine supplies preset support, including when
the composer already contains a draft. Engines without preset support keep the
ready message for startup drafts and offer agent controls in the composer.
While a composer entry is retained, its explicit preset choice takes precedence
among presets matching the session's current agent settings. The owner
handles `creationRetry`, `creationCheck` and `creationDiscard`. Failed/unconfirmed
creates retain writing, and checking or reconnecting never replays creation.

The optional `state.sessionMentions` capability enables sidebar drops and the
@ picker. Workspace supplies at most 50 candidates from already-loaded session
windows; drag payloads retain their backend generation. The composer owns drag
feedback, query consumption and focus. Session references have a single chip-only
representation and never add an editable @title copy. The store owns deduplicated context (up to
eight sessions), retained drafts and delivery recovery. Mentions clear with an
accepted send and return to their original draft after rejection or an explicit draft restore,
including when navigation overtakes the reply. Send carries optional numeric
`sessionIds`; the client and backend validate the bound. The backend resolves those
identities through its existing conversation exporter only on explicit send,
adds at most 4,000 snapshot characters per reference and retains the full export
for agent lookup. Unresolvable references prevent submission. Ordinary message
and queue projections omit snapshot blocks, preserving receipt reconciliation.
User transcript items also carry up to eight `mentions` with only a session ID
and title, recovered from saved snapshot headers. The shared codec validates these optional
fields and strips extras. The store includes them in optimistic prompts; both
pending and saved references become read-only chips inside the sent message.
History reload reconstructs them without re-exporting referenced sessions.
Older engines omit the capability and retain their original send contract.

- `SessionChatClient` uses `BACKEND_API` for JSON, including commands and uploads.
  The renderer HTTP client validates replies, coalesces reads and owns deadlines
  and cancellation. The portable client also reads SSE and awaits each applied
  page. Electron owns credentials and window admission.
- `SessionChatStore` owns one visible transcript window, its live cursor,
  mutation epochs and feedback. It releases the stream on navigation, hiding,
  minimization or destruction. A minimized Electron window pauses chat reads
  even on systems that keep its document visible. The HTTP client keeps the stream open and resumes from
  the last applied cursor after an interruption. Pending writes can finish on
  their original backend, and their replies apply only to their original
  conversation. Reconnect and refresh issue reads only.
  The reader consumes heartbeats without waking the store. Live updates retain unchanged conversation inputs.
  Text appends to the latest reply or thought reuse the ordered record window
  and still apply the normal retention limits. Compact turns retain their
  rendered projection while their immutable records, disclosure and status
  are unchanged. Media and saved work disclosures follow their relevant
  records independently of ordinary text updates.
  Backend resets reconcile the authoritative suffix, including rewinds while
  a session was cached. An overlapping first row lets both background resets
  and explicit refreshes retain the loaded prefix when the prompt context
  still matches. Rows repeated in the suffix use its authoritative positions.
  A page read across a rewrite reopens the new tail. Interruptions retain the
  transcript, scroll position and draft.
  The reconnect message appears after a short delay. Confirmed non-configuration
  actions reconcile through the open stream.
- Explicit paging pauses the watch and resumes it when the page arrives.
  Background opening reads run alongside the watch and contribute only older
  records. Live state, delivery receipts and the replay cursor stay current.
  Live updates refresh runtime state while the user reads a historical window.
  The engine's optional `state.activePromptId` identifies the foreground turn
  independently of paging. A visible slice of that turn keeps Working and its
  open work timeline while the retained transcript waits for a return to latest.
  Older engines omit the prompt ID and use the latest visible turn when following live.
  A forward page that reaches latest establishes a fresh live snapshot before
  incremental reading resumes. Returning to latest keeps the
  historical window and its cursors until the fresh snapshot succeeds.
  Older engines without `chatStream` use bounded long reads and the same history controls.
- Explicit reader paging keeps at most 320 contiguous raw records. When hidden work leaves the
  newer edge, `session-chat-tail` retains compact prompt/reply, media and outcome
  context for up to 16 nearest turns, 80 records and 256,000 text/input characters.
  Source message boundaries keep a progress update from merging into the answer
  and changing its mounted identity. Context never supplies pagination or delivery
  cursors; following pages consume it without duplicate replies. Explicit history
  replacement and session navigation release it. This keeps short collapsed turns
  readable without retaining every tool record or fetching the full transcript.
- `SessionChatDrafts` keeps a 20-entry cache of live composers per workspace.
  It reads unsent text on demand from the local app, keyed by saved window,
  configured machine, task and session. Edits reach main independently of
  backend availability, and a restart restores the text when that composer
  opens. Attachments and mention chips have a window lifetime.
  Entries with unsaved changes or unresolved writes stay in memory. The local
  draft stores a pending delivery ID and its text separately from newer edits
  before dispatch. A rejected send restores its original text, files and
  mentions ahead of later edits. Accepted sends clear the pending submission
  and preserve later edits. Reopening and reconnecting resume a bounded read
  of the exact request receipt. A matching transcript or queue row can wake
  the check and preserve animation identity. Only the command reply or its
  scoped receipt confirms delivery. Older engines and interrupted handoffs
  may leave delivery unconfirmed. After one receipt read the composer is
  available for new writing. Bounded background reads, a settlement hint,
  reconnecting or reopening the session can resolve the earlier send.
  The sent bubble stays in the chat while a receipt is still being checked or
  is pending, and a pending one is read again every 15 seconds. Only a final
  answer replaces the bubble: Saved messages then holds the copy separately
  from the editor, with no automatic resubmission. Edit as draft returns it to
  the composer. The disclosure opens by itself for a definitive rejection. A
  copy leaves once the same text appears in the conversation after the send.
  If all eight receipt slots are occupied, the workspace outbox journals
  the new request independently and preserves the earlier copies.
  The workspace outbox likewise keeps unresolved sends separate from waiting
  writing and offers Retry only after a definitive rejection.
- `session-chat-transcript` projects provider-neutral items into stable turns,
  pairing tools/results by tool ID and preserving commentary, reasoning,
  unknown tools, orphan results and explicit failures. Fresh prompts alone opt
  into entry motion; initial history stays still. Claude's streamed and saved
  blocks can use different IDs and indexes. The view pairs corresponding blocks
  within the same provider message, keeps their position and render identity,
  and uses the saved content. Across a reset the projection keeps only matching
  render identities from the prior page. Raw history and pagination use the
  current provider IDs.
- The conversation-owned `ChatTranscriptProjection` reuses completed exchanges
  and unchanged tool steps, including parsed presentations. Runtime-only queue,
  usage and activity changes do not replace transcript inputs. Reset/paging
  replies reconcile equal records before projection; eviction and navigation
  release their cached turns. Streaming text changes only its active turn.
- The store keeps a bounded mapping from durable prompt IDs to their temporary
  render IDs and ephemeral send origins for the current transcript window. Receipt
  reconciliation retains the mounted turn and its animation; a receipt before
  the first paint also retains `isNew`, so the bubble and Working enter together.
  Older pages retain transcript order during a send. The pending prompt starts
  after the last visible record known at submit, and a matching saved receipt
  keeps its authoritative position in history.
  Domain intents keep the durable ID, and origin data never crosses the bridge.
  Paging prunes this mapping and session/backend navigation clears it.
- Queued messages retain their optimistic render IDs through saved receipts, too.
  The mapping is bounded by the current queue, pruned when messages leave, and
  cleared on session/backend navigation. Queue actions use the saved ID.
  Steer and an idle Resume show the outgoing prompt immediately. Automatic
  sends follow the engine's optional `state.dispatchingPrompts` signal, even
  before the native user item or any assistant output arrives. Queue removal
  alone can be a cancellation. The handoff reuses the normal bubble entrance
  and queue exit, preserves scroll following, and keeps the bubble mounted
  when the native item arrives. A rejected handoff restores its queue row when
  the engine still holds it. The temporary prompt never becomes a history
  cursor or a saved transcript record.
- `session-tool-heading` gives live and saved tool calls the same action name
  as their status changes. A standalone receipt uses Result with the retained
  invocation target or the available action name. `session-chat-tools` selects
  bounded presentation blocks for all normalized tool kinds. Commands separate purpose, working directory, stdout/stderr
  and reported exit/interruption facts; file tools preserve code whitespace and
  show replacement diffs or colored patches. Search, web, plan, agent, question,
  workspace, symbol and skill tools expose their domain fields. Generic/MCP results
  unwrap text and structured data, avoid duplicate receipts and describe attachments
  without embedding untrusted media. Pending approvals use the same field renderer.
  `session-tool-evidence-layout` places bounded results, diffs and plans before
  their request context in the expanded call. The terminal shows captured text
  alongside useful structured fields. Shortened output access stays in the work
  timeline alongside its tool.
- Command outcomes come from the backend for both live and saved work. A reported
  exit of 1 stays visible without a failure count for simple search misses,
  false file tests, missing command or process lookups, comparisons that found
  differences, and PowerShell log reads that returned
  output before a final optional wildcard read. The optional `execution.expectedExit`
  flag keeps expanded details consistent with the timeline. Interruptions and
  unrecognized nonzero exits still count as failures. When the backend marks
  `execution.outputIsText`, the renderer treats the result as plain output, including
  JSON and log lines that resemble another command's receipt.
- Codex history restores native command, patch, MCP and web-search receipts with
  the live stream's tool IDs and orders native prose and calls by their recorded
  start within the turn. Code-mode `exec` envelopes are omitted when native
  receipts supply the work, retaining separate output and exit/error status for
  each tool. Envelopes without supported native receipts remain inspectable.
  Codex assistant phases survive streaming and history reload. Earlier commentary
  stays with the turn's activity. When a run ends before posting a final reply,
  its latest commentary remains visible. Compact transcript exports label the
  latest interim text as Progress update until a final reply arrives.
- Claude tool calls share the same message/tool ID in live events and saved
  history. Split thoughts and text use the API block index when the saved
  record supplies it. Legacy split blocks that share an index retain separate
  identities. The Claude provider omits its synthetic image-source notes from
  live and saved chat. Saved attachments come from the original prompt.
  Pi uses the native message timestamp and occurrence for prompt and prose
  identities and the native call ID for all tool events. OpenCode
  waits for message metadata before publishing its parts and retains active
  parts and completed tools when a reconnect snapshot lags the socket.
- `SessionChatContent` reads original long messages, tool input and output in
  16,000-character pages. Its modal owns focus and cancellation. Content is
  rendered as text, including HTML returned by tools.

The backend adapter supports Claude, Codex, Pi, OpenCode and Antigravity.
Antigravity connects to the official CLI over ACP in the task workspace.
The picker reads the model catalog before the first message. The same read
discovers Antigravity's native planning and approval capabilities. The
Plan/Code switch is separate from the permissions menu, which includes Full
access and shows Auto when the CLI offers it. Changes apply to subsequent
turns and are disabled during a turn.
Task turns start
on direct desktop chat submission. The runtime restores saved transcripts
without launching the CLI, and resumes the native conversation when it
receives the next message. Its runtime advertises `canSteer: false` so the
composer queues follow-ups and disables steering on queued rows. See
[Antigravity setup](../../../../desktop/README.md#antigravity).

Codex
projects native user-message receipts into the live transcript, including prompts
dispatched from the queue or steered into an active turn. Live and saved native
receipts share the provider item ID; rewind/fork retain their saved record anchors.
Duplicate start/completion events do not add another turn or reload history.
Desktop Codex
sends request acknowledgement once the runtime owns the turn, without keeping
HTTP open until generation finishes; existing completion-waiting callers retain
their default behavior. Later failures still use the runtime error/state feed. Questions include
Claude's permission-backed AskUserQuestion and provider-native questions/MCP
primitive form fields. Permission decisions target the actual pending request;
one-shot requests omit Always allow. Model/permission choices come from runtime
capabilities. Archived sessions are read only and load persisted history without
attaching a runtime.

## Background work and activity

`SessionActivity` in the composer controls summarizes work that outlives its turn
and runtime events worth noticing. It reads the optional `state.work` field, which the
backend's `desktop-chat-work` projection builds from the runtime's authoritative
`backgroundWork` list, enriched by its task/agent records:

- `running` (at most 16): live agents and background tasks with start time,
  latest summary/tool, usage, an orphaned flag (launched by finished work) and
  foreground/background identity, native lifecycle state, model and context occupancy,
  plus `stoppable` only when the harness implements the stop operation and reports
  the item stoppable. Foreground child agents are included; detached shell tasks
  still require the authoritative runtime registry. `totalRunning` preserves the
  count when more than 16 live rows exist.
- `recent` (at most 12, newest first): failed or cancelled hooks, finished/failed
  background work, retries while the affected run is active, context compaction,
  high-priority notifications, transcript sync and plugin failures. Successful or
  running hooks, progress ticks and quota data (owned by the agent menu) are dropped.

The trigger is absent when both lists are empty. With live work it reads
“N in background” plus the longest elapsed time, including after the reply ends.
Otherwise warnings/failures from the last 30 minutes flag “N issues” until the panel
is opened; older history leaves a quiet clock button. The CDK dialog traps and
restores focus, closes on Escape or
outside click, and stays open with an empty state if the work finishes underneath it.
Elapsed times tick locally each second while work runs. An open history panel
refreshes relative times every 30 seconds. Once closed, an idle panel wakes
only when its next unseen issue expires. Activity data comes from the selected
chat feed.

The panel lists **Needs you** (work waiting on a decision), **Running** and
**Recent**. Every row has the same shape so the list scans quickly: a status glyph,
the task title with a secondary agent identity, time in one right-hand column, and one
summary line. Only exceptions carry colour: the Needs you card and tags such as
“Left behind” or “Starting”. Model, usage and context belong to the agent
inspector, not the list.

Codex leads with the delegated task/path name (humanized for display), falling
back to the assignment's first non-empty line when the path is absent or merely
the agent role. Its nickname sits beside the title; the role stays in inspector
facts. Titles stay fixed while progress changes, and completed work and its saved
inspector use the same task title. Older engines retain their label/role display.

- `session-activity-model.ts` holds the pure presentation model: sections, the
  per-row tag/summary/accessible status, event output rules and formatters.
- `SessionWorkRow` (`ex-session-work-row`) and `SessionEventRow`
  (`ex-session-event-row`) are presentational list items (`role="listitem"`) sharing
  `session-activity-row.css`; they emit intents and own only local disclosure.
- `SessionActivity` composes them, owns the trigger, open state and the shared
  one-second clock, and forwards intents to the connected owner.

An inspectable row opens the agent from anywhere on the row. Stop and Run in
background share the time cell and appear on hover or keyboard focus (always
without hover); the requested row reads “Stopping…” until the command settles.
**Answer** appears on waiting work only while the conversation holds an approval
or question; it closes the panel and then focuses that decision, so the CDK focus
trap's restoration cannot win. Failure output keeps its lines in a code block
clamped to four lines, with a local Show more/less toggle.

Stop sends `{ type: 'stop-background', id }`. The client accepts only `task:`/`subagent:`
keys; the backend rechecks that the runtime still lists the item before calling
`stopBackgroundTask`/`stopSubagent`, so a stale row cannot stop reused work. The
turn itself is never interrupted, and the command is never replayed. The legacy
`activity` list is derived from the same projection (live work plus warnings) for
older desktops; engines without `work` show no activity trigger.
`session-activity.mjs` captures running, stop, issue, quiet and narrow
reduced-motion states in both themes.

The backend keeps at most 32 short-lived selected-session observations. It
subscribes before hydration and samples the feed revision before reading. The
next projection catches changes that arrived during the snapshot. When the
resume cursor is available, changed records and appended text fill the gap.
Persisted history is read at entry, explicit paging, history invalidation or
after a gap in the bounded live window. Simultaneous runtime/history reads
share their work. Providers still own source transcript reading. Their `getHistory`
interface currently returns full history inside the backend. The backend joins
saved and live rows at shared IDs before picking either page edge. Both paging
directions use the same row order and prompt context. The feed carries the last
observed live window through completion until the durable transcript contains
its rows. Explicit rewrites clear this handoff. Stream replay and legacy polls
send append/update events only with a verified overlap. Reorders and gaps return
a fresh bounded snapshot. Idle connections send transport heartbeats without
projecting a transcript. Legacy reads still wait up to eight seconds with an
unchanged cursor.

Progressive loading is enabled by default through
`SESSION_CHAT_PROGRESSIVE_LOADING`. A cursorless opening requests up to
**2,048 projected records, 80 prompts and 2 MiB** with compact completed turns
and deferred tool evidence. The store fills the available window immediately,
including while the session is running. On engines with smaller pages it starts
from the latest reply and reads backwards automatically. One older page can
remain ready beyond the window. Scrolling to its edge uses that same read,
including if it is still in flight. Paging farther back prepares the next older
page while preserving the reading position. Navigation, hiding and scope changes release it.
A cold conversation
open shows a transcript and composer skeleton after 150 ms. The real chat
renders as soon as the page is ready, with the latest reply positioned before
paint. The placeholder surface crossfades to that view over 140 ms while the
composer stays interactive. Reduced motion swaps the surface immediately.
Cached conversations, new-session drafts and background history reads use their
existing content immediately. History prefetch preserves the reading position.

An override can start in window mode at **320 records / 2 MiB** and defer
older pages until scroll intent. If an uncached opening takes more than
**1,750 ms**, the application-wide `SessionChatLoadingPolicy` retries it in
progressive mode with an 80-record first page and switches the other chats on that connection. The deadline
applies only to uncached openings. Navigation, hiding, pausing and destruction
cancel it. Backend scope rotation and app restart reset the adaptive choice.

Preview application boundaries that override `BackendClientService` also provide
`SessionChatLoadingPolicy` at that boundary. Individual chat/workspace owners
inherit it, so recreating those owners cannot reset the connection's fallback.
The connected workspace preview accepts `?chatLoading=window` for exercising
the window-mode override and its fallback.

The optional `loadingMode: 'window' | 'progressive'` request selects these bounds
for latest/live reads. Adjacent history pages remain at most 80 / 512 KiB in both
modes so paging retains overlapping raw records and an inspected tool's anchor.
Omission retains legacy 80-item pages; older engines may
ignore the new option and continue returning those pages. The shared codec validates the
option and the corresponding reply bound. Active-session fallback hydration shares
the backend's in-flight source/runtime reads; cancelled responses skip projection.
If the entire latest snapshot falls inside a single turn, the renderer reads
backward to its prompt and publishes the assembled turn together, retaining
earlier messages that came back on the same page. Its
messages and collapsed activity counts are available on first paint. Evidence
inside individual tools remains on demand. The stream acknowledges the original
snapshot only after hydration, so later events apply to the assembled transcript.
Navigation cancels the current read, and a history rewrite discards the collected
pages. The opening read uses the saved timeline bounds of 4 MiB and 32,768 records.
If the start cannot be loaded, the chat shows the available tail and offers Refresh.
Cached conversations render immediately while the renderer requests the
latest saved page, including provider writes that happened without a live event.
A connection interruption in the selected conversation resumes from its last
applied cursor. When the cache contains a running, waiting or dispatching turn,
the reader can scroll immediately. Live controls wait for current engine state.
On a supporting engine the workspace prepares a validator for the retained rows
in idle time. Reopening can join that preparation or generate it on demand.
The current state confirms controls, while matching row ranges keep their
existing objects. A text append updates just that reply. The fresh opening order
removes rewound rows and places new prompts and saved turn summaries correctly.
Navigation or hiding invalidates an outstanding comparison. Older engines
continue with their ordinary bounded openings.
The backend provider's source-history
API remains a full-history read, so a cold provider parse can still dominate
initial latency.

### Saved turn activity

- A settled turn can occupy one saved entry with its prompt, latest reply
  blocks, elapsed time, counts by tool category, failures and the first three
  changed files plus the full file and line totals. Complete saved turns in an
  ordinary window and the paginated Changes review use the same reconciliation.
  The default profile requests compact entries for recent saved turns too.
  Older engines may return small recent turns inline. A prompt with no hidden
  work stays inline. The engine selects at most 40 summaries per ordinary history read
  and keeps the current live turn's stream and saved completion handoff
  available. Replies exceeding eight blocks or 128 KiB use the ordinary
  history window so all their visible text stays accessible.
- Summary selection occurs only at complete saved turn boundaries. Backward
  paging uses the prompt ID and forward paging uses the last source ID. A
  page starting or ending inside a turn uses ordinary rows at that seam.
  The renderer counts visible reply blocks toward its history window.
- Opening Worked requests a compact timeline. Each tool call carries the same
  heading and outcome as the ordinary timeline, plus an optional result ID.
  Its paired receipt uses an empty source slot or carries bounded image
  references. Viewed images render inside the matching tool disclosure. Other
  inline previews retain their receipt positions. Commentary and
  the visible reply stay in order. The entire timeline appears in one update.
  The desktop requests the whole compact timeline in one response, up to 4 MiB
  and 32,768 source slots. Above either limit the disclosure reports that the
  activity is too large to open. Older engines may return bounded work pages.
  Each of those pages must match the turn revision and advance contiguously
  before the view publishes the timeline. Repeated provider row IDs retain
  their first position and latest value.
- The window-local cache retains up to 16 complete snapshots or 1.5 MiB of
  serialized data, keyed by backend scope, task, session and turn revision.
  A 220 ms mouse dwell over the reply, keyboard focus on Worked, a 60 ms dwell
  on Worked itself or a press on it (before the click lands) can warm an
  activity read even while another disclosure is loading.
  Moving within the same turn preserves the dwell. Opening joins an active read,
  continues a warmed legacy page from its cursor, or uses the complete snapshot
  immediately. Up to three unopened warm-ups keep running, so
  moving between turns lets earlier reads finish into the cache; returning to
  an in-flight turn reuses its read. A fourth uncached dwell cancels the oldest
  warm-up, including a held first batch of a large turn. Closing the
  disclosure cancels its read until a fresh interaction. Hiding the chat or
  switching conversations cancels pending reads.
  Scope and revision changes discard stale results. A sustained dwell can warm
  the current revision when the conversation is available again.
- The reply and counts stay available throughout. Open sections and tool
  disclosures survive releasing a turn's rows after collapse. Reopening
  stages previously visible tool evidence alongside the compact timeline.
  Unopened groups mount their count controls and defer their folded tool rows.
  A failed read offers retry in place. The reveal respects reduced motion.

### Tool evidence

Normal windows, live updates and saved activity pages opt into deferred tool
details. Compact timeline tools share their enclosing turn revision and resolve
their call and receipt within that exact saved turn. Ordinary rows carry
individual evidence revisions. Counts, file-change metadata and inline media
references remain available. Older engines can send inline evidence with the
same row UI.

Viewed images load by receipt and media ID when the tool body opens. The same
bounded media reader serves the live chat and saved timelines. Closing the
tool releases the image after its exit. An image whose call is on another page
opens in its Result row.

Opening a tool starts one bounded read for its call and its receipt when
available. A 100 ms hover or visible focus on a closed tool heading, or a press
on it, warms that same read first. Up to four unobserved warm-ups run at once;
a newer intent beyond them cancels the oldest, an open adopts its warm-up and
frees that slot, and a completed warm-up leaves only its cached evidence. Failed warm-ups stay uncached, and hidden or disconnected
chats drop them. A raw history page that contains only the receipt shows a named
Result row and opens that same pair. A result without a known call opens by
its own identity. Collapsed tool bodies stay deferred while the reader scans
the timeline or expands a group. The
conversation owner shares an in-flight request for matching open references and
cancels it when the last observer closes, leaves the current page or changes
session. A receipt arriving for an open call changes its reference and replaces
the requested evidence in place. Hidden or disconnected chats pause pending
reads. Closing the tool releases the mounted evidence after its exit.

Successful reads are kept in a window-local LRU of 48 entries and 1 MiB of
serialized evidence. Entries are scoped by machine, task, session and either the
saved turn revision or the individual item revisions. The heading stays in place during a read, then the evidence
opens in one fold. Failed reads can be retried in place. Evidence
uses the existing preview, Details and original transcript reader.
Counts describe observed operations, including calls whose completion is
unknown. Codex compound reads show their other paths and reported command steps
in the evidence. Saved image views are tool operations with recorded paths and
use the same confined media reader as other transcript images.

### History window and related reads

History windows also carry an optional
bounded `leadingPrompt` when the first item belongs to an earlier user message.
That prompt supplies the turn identity and reminder without moving the page cursor
or claiming that the intervening evidence has loaded. It survives item eviction
and cached reopening, and disappears when its actual user row enters the window.
Older engines can omit it. The progressive opening retains its bounded window
as live output arrives. A fully loaded raw turn can extend the ordinary
320-record cut to its prompt, up to 32,768 records.
Earlier-history reading windows retain their 320-item budget. Scrolling near either
edge automatically loads an adjacent page and evicts content at the opposite edge.
Stable row anchors preserve the
reading position, and loaded history never opts into arrival motion. The optional
`following`/`next` contract continues forward without gaps while live state keeps
refreshing. Live state changes update the composer and the identified active
turn when a slice of it is visible. Sending reconciles the live tail first, and the draft
stays editable while reading. Engines without forward cursors retain an automatic return to their tail
when scrolling down through an evicted window. Ordinary display text is shortened at 16,000 characters,
with explicit access to the original paged content. State, queue, model and
activity collections have separate finite bounds; main caps the complete reply
at 4 MiB. Feed expiry/rewrite produces a fresh bounded tail rather than a
pretend lossless event log.

The integration deliberately hides unavailable dictation, mention,
fork, side-chat and queue edit/reorder controls. File links request the selected reply’s Changes
panel; external HTTP(S) links use the existing main-process navigation policy.
Richer MCP schemas remain a separate integration. Child transcripts open
on demand through `sessionChatAgent`; pages join a bounded 320-item scrolling window,
reject stale replies and cancel on close/navigation. Evicted agent pages retain
only their opaque request cursor so scrolling down can reload the same snapshot. The inspector (`SessionAgent`)
pins the assignment above the transcript (folded when long) and drops the
duplicate opening user message. Tool calls and their results render as the main
thread's `ToolStep` rows; reasoning folds locally. A waiting agent points to the
main conversation, which owns decisions. Messages load automatically at either
scroll edge, and the footer states when the snapshot loaded; Refresh is the header's icon action. While
the agent is still listed, its live record supplies the split title/role and the
reported usage (tokens, tools) for the header. See [cross-harness Activity design](../../../../../docs/session-activity.md) for provider support and feature boundaries. The desktop connection layer and legacy app are unchanged.

Run the standard desktop checks and the backend `desktop-chat.service.spec.ts`.
The preview-only `SessionChatFixture` powers the connected workspace and
`scripts/desktop-capture/scenarios/session-chat.mjs`; it never enters the
production import graph. It verifies themes, tools, decisions, responsive typing,
draft retention, delivery uncertainty, original-output pages, history and reduced
motion through the real Angular components.

## Harness choice

The composer’s agent chip opens settings with a Harness segment using the connected backend registry's
bounded provider labels (currently Claude Code, Codex, Pi and OpenCode). Optional
`providers` and `providerLocked` state fields keep older engines compatible;
without them, the desktop retains its previous read-only harness display.

A pre-start selection persists through the existing session provider operation.
Its command carries the expected current provider, validates registration and
pending work, and reuses the same native-conversation lock as legacy/MCP callers.
The draft stays editable and retained while the owner rejects old provider reads,
reconciles the new selection and loads that harness's model/permission options.
Interrupted changes are never replayed. Started conversations keep their harness;
create a new session to choose another.

A committed thinking choice appears immediately for the selected model. The
store serializes setting writes and keeps the requested effort through command
acknowledgement, including when a pre-command read reports the old setting.
After success, the next bounded read resumes at the existing cursor. A rejected
write restores the authoritative effort and surfaces the command error.

Cold sessions are observed without invoking provider attachment/prewarming hooks.
A non-initializing runtime-state read prevents OpenCode from creating a native
conversation just by displaying the picker. Once a native conversation starts,
the existing attachment lifecycle resumes. Existing one-argument runtime reads
retain their previous initialization behavior.

`session-harness.mjs` verifies real radio-group keyboard navigation, all advertised
choices, changing back and forth, draft retention, model refresh, narrow layouts,
both themes and locking after the first prompt with preview-only provider data.

## Reply boundaries

The latest nonempty assistant reply stays outside collapsed work even when a
harness appends tool receipts or system records afterward. If there is no final
reply yet, the latest available prose represents the turn. Earlier commentary
and trailing work evidence remain inspectable in the timeline.

A locally sent prompt owns early runtime output until its durable user receipt
arrives. Projection inserts that pending boundary before newly arriving items;
reconciliation orders a late receipt before output already received for it.
Queue feedback has separate ownership and cannot replace the active pending
prompt. Only the current reply streams; waiting, tool work, completed turns and
retained thinking lines do not retain an answer cursor. Empty/loading states
follow the projected conversation, so the first send immediately replaces the
welcome card even before history contains a user item.

`session-reply-boundaries.mjs` reproduces trailing records and deliberately late
user receipts through the preview adapter in light/dark and narrow layouts.

The projection supplies `answerBeforeStepId` for work following the latest
assistant text. The projection also supplies `answerId`, so that message keeps the same
Markdown instance when it becomes earlier commentary. Tool results remain paired
with their original calls, even across a steered prompt. A late receipt updates
its call in place. One
flat timeline retains tool instances, disclosure and focus across message boundaries. `session-work-order.mjs`
checks this ordering, tool/work disclosures, top hover/focus summaries, keyboard
operation and narrow reduced-motion layouts in both themes.


## Designed composer

Reasoning choices come from each model rather than a generic harness-wide fallback.
Codex preserves its ordered `supportedReasoningEfforts`; Claude uses its SDK's
`supportedEffortLevels`. OpenCode filters disabled native variants, orders known
efforts from low to high and retains custom variant IDs in their native order.
Pi uses its model thinking mappings (including off/minimal and explicit xhigh/max
support), reconciles a live selection with `get_available_thinking_levels`, and
applies changes through `set_thinking_level` before prompting. Catalog failures
and unknown model capabilities do not invent supported efforts. Both live
settings and preset catalogs carry these same per-model capabilities.

An explicit Claude model selection is saved with its session and restored before
the first chat read or CLI launch after a backend restart. It retains its catalog
alias across context updates, preserving custom display names and per-model
thinking choices. When the runtime only reports a wire model ID, the SDK's
`resolvedModel` catalog field supplies the match. Model changes publish state
before startup and apply to a warm query in place. Native model-change receipts
are control traffic and are omitted from live and saved conversation turns.

The connected chat now uses `Composer`’s Plan/Code switch, agent chip and
permission picker directly. Harness, model, thinking and fast mode live inside
the agent popover; the toolbar stays on one row. All choices use authoritative
model catalog entries; chat and preset selectors never add a synthetic provider
default with unknown capabilities. An unresolved model prompts Choose model
without guessing its identity or thinking support. All changes use authoritative
state with busy/error handling, retain the draft, and reject archived/historical
edits. Harness changes retain the agent menu and its focus while the new catalog
loads; settings and sending stay blocked until the new provider is confirmed.
Engines advertising `presetCatalogs` also supply the selected harness's model
list independently of a running conversation. One scoped catalog read starts
when that session/harness becomes active. Opening the picker rechecks the
catalog after ten seconds, keeping existing choices usable during the read.
An explicit refresh supersedes a pending background check. An unlocked session
prefers the latest catalog. A locked session keeps its live model capabilities
and falls back to the catalog when its own list is empty. Discovery
shows loading and retryable errors, and the agent menu's Refresh models action
requests a fresh provider probe. Selection, machine changes and teardown cancel
the read and discard late replies. This never submits or replays a prompt.
Escape or an outside click dismisses the menu and restores its opener.
Queue removal/steering restores composer focus before a row disappears.
Enter sends or queues, Alt Enter steers, Shift Enter inserts a newline, Shift Tab
toggles mode, Cmd/Ctrl J opens agent settings and Cmd/Ctrl . stops a running agent.

Optional `controls`, `fast` and model capability fields are additive for older
engines. Thinking and fast changes use validated actions on the existing named,
scoped command API. The backend checks the selected model before delegating,
and advertises only installed provider operations. Catalog discovery probes only
the selected provider, without starting its conversation or reading repositories.
Missing capability metadata hides the
new controls. Mentions, dictation and preset/fork integrations
remain hidden until their corresponding platform operations are available.

`session-composer.mjs` verifies settings, nested Escape/focus, keyboard modes,
permissions, multiline input, queue/remove/steer/stop, retained uncertain drafts,
container-responsive layout and reduced motion in both themes. `session-harness`
verifies changing harness inside the popover and locking after the first prompt.
`session-model-discovery.mjs` covers a cold runtime, discovery loading/failure,
explicit refresh, recovery without sending, retained drafts and restored focus
in both themes, including a narrow layout with reduced motion.

The agent menu follows the standalone ZIP’s fixed-column form and usage block.
Live context/token values come from the selected session. Optional `planUsage`
now crosses the existing scoped chat feed and shared validation codec.
Only matching Codex/Claude OAuth subscription data is projected; API-key sessions,
older engines and unknown usage omit the quota UI. At most eight provider windows
reach the UI. Their remaining percentages drive the clock ring, delayed
hover/focus card, menu bars and low/exhausted notices above the composer.
Reset times use the user's locale and refresh while mounted. Passing a reset
does not invent replenished allowance: the display waits for a provider update.
Claude reads subscription windows through the optional native SDK usage API on
prewarm, runtime reads and activity, with coalescing and a one-minute cache per
runtime (including failures). The read skips behavioral transcript scans, never
starts a process, and publishes independently of context/model reads. Its
availability flag establishes subscription data before the first prompt; explicit
API-key metadata suppresses it. Live subscription rate-limit events remain a
fallback for older CLIs and supersede pending reads. Retired runtime replies are
discarded. Codex uses its existing coalesced account-limit refresh and notifications.
No extra repository reads, account credential access or renderer networking is added.
The notice follows the design's context/quota priority and returns focus to the
composer on dismissal. Automatic plan pausing/resume, Send at reset, cross-agent
forking and account-wide island notifications need platform execution support;
this display integration does not promise or simulate them.
The menu’s snapshot stays mounted through
its inert exit. The dedicated `/agent-picker` preview and `agent-picker.mjs`
verify the full reference component independently of transcript motion.

Antigravity meters quota per model, so it reports the optional
`SessionChatState.modelQuota` (tier plus per-model state) instead of `planUsage`.
`sessionModelLimits` maps the reported models; an exhaustion-only report ends at
its reported reset because there is no fraction to go stale. The selected
model's limit becomes a model-scoped `plan` (`scope: "model"`) for the ring, the
hover card and the notice, which names the model and points to another one. The
other models' limits are rendered beside their rows in the model menu. Antigravity
context comes from ACP `usage_update` reports through the existing `context` field.
`session-antigravity-quota.mjs` covers context, the exhausted selected model,
choosing another model and narrow reduced-motion layouts in both themes.

`session-quota.mjs` exercises connected quota updates, the tighter weekly/model
window, hover and keyboard disclosure, low/exhausted states, dismissal focus,
missing/API-key data and narrow reduced-motion layouts in both themes.


The component-owned `SessionChatPresets` controller owns preset view models, stable chosen identities, the retained creator draft and stale/disposed reply checks. Transcript state remains in `SessionChatStore`.

Starting presets use the optional bounded `SessionChatState.presets` capability.
The blank chat centers one composer beneath the starting presets, with the
welcome area scrolling independently on short windows. Custom opens the preset
creator with the current harness, model, thinking and fast-mode configuration
and an empty name. Editing or cancelling
this local draft leaves the conversation settings unchanged. A saved-card
selection submits one
`preset` action, validates the entire mix before applying it, reconciles state,
and restores typing focus only while the same session is selected. Typing and
its draft remain available during configuration. Started sessions and archived
history do not expose starting choices. Engines omitting presets keep the agent
picker and composer without unsupported controls.

New preset and the agent menu’s Save as preset open a local named draft for the
initially selected harness, with an editable Harness dropdown when the engine advertises `presetCatalogs`. Model, supported thinking levels and fast mode stay
local until Create. A `save-preset` command carries a stable draft identity;
settings append it transactionally to the existing 24-preset storage, without
changing legacy startup defaults. Successful saves put the new card first and
apply it to this unstarted session. Rejected saves retain the draft; uncertain
writes use the existing explicit conversation reconciliation and are never
replayed. Closing a pending creator or changing sessions rejects late UI work.
The backend checks workspace/session ownership and prevents other desktop chat
commands from interleaving with a preset application. Partial
provider failures retain saved presets and require inspecting reconciled agent
state. Editing a preset never starts a runtime or sends a message; Create applies settings through the chosen harness’s existing setters.


The optional `presetDefault` snapshot enables the quiet Default dropdown above
the cards. It changes the connected machine's default provider/preset and applies
that mix to the current blank chat. Ordinary card selection remains session-only.
The Default card label and selected ring have separate meanings. The dropdown
lists the existing bounded 24-preset catalog. Engines without `presetEditing`
retain a six-card window that makes room for the selected and default presets.

With `presetEditing`, the first six entries get full cards and Option+1–6.
The remainder follow in responsive slim rows, with Custom last in the entire
order. The blank chat previews up to two slim rows and compacts as vertical
space shrinks. Edit shows the entire catalog and keeps New preset in the heading.
The composer stays visible with its draft and becomes interactive again on Done
or Escape. In Edit, click a card or its pencil to open the retained preset
dialog. On the start screen, a pencil or E on a focused card opens that dialog
in place.
Drag a grip or use Option+Arrow keys to reorder. Remove or Delete offers a short
undo window.
Removing the default selects the first eligible preset in the remaining order.
Undo restores the original position and defaults if the catalog revision is
still current.

When a user adjusts a saved starting preset through the composer, the chat
uses the adjusted settings and the grid clears its selection. Choosing the
saved preset again reapplies its settings. The chat-only override popover
is retained behind `SessionChatComponent.showPresetChanges`, disabled while
its placement is under review.
The existing edit dialog can also take the current mix as a draft. If the
chat still uses the preset being edited, saving a changed mix reapplies it.
Chat-specific adjustments are preserved.

Update, reorder, remove and restore actions compare the catalog revision
inside the settings transaction. They can change future defaults and update
active chat feeds while leaving the current conversation's agent intact.
Reorder preserves stored slots for unregistered harnesses, and deletion of a
legacy default clears the legacy values that could regenerate it on reload.

Default writes and creator choice reuse existing settings columns. A settings
transaction compares a revision of the provider and canonical preset catalog,
then writes the provider and default flags together. Replies include validated
before/after snapshots for a seven-second Undo notification. Undo restores future
provider defaults without changing the current agent or deleting a new preset.
Its revision precondition rejects overwriting another client's later edits;
neither writes nor Undo replay after reconnection. A new toast identity resets
its timer, and its owner clears notifications/stale replies on navigation.
Older preset-capable engines without this field retain their existing controls.


The creator groups its default preference below the agent controls, using SetRow and
Segmented. Keep current preserves the saved default; Use this preset requests
the new default when Create succeeds. Both choices have full button targets and
radio keyboard navigation, and disable while busy, blocked or closing. The
creator initially chooses Use this preset when the backend reports no default,
and Keep current when a default already exists. That initial preference is
captured when the draft opens; explicit edits survive harness/model changes.
The selected choice stays local until creation. No default mutation happens
while editing this form.

The backend separately remembers the last successfully used harness, model,
thinking level and fast mode after agent changes or accepted sends. New sessions
use this persisted mix when no explicit preset or legacy provider default is
configured. Explicit session harness choices and configured defaults win;
remembering a mix never creates a preset or adds a Default label. Passive reads,
failed commands and default Undo do not replace it. The additive settings
migration preserves it across backend restarts without a renderer cache.


The optional `presetCatalogs` capability adds the named scoped
`sessionChatCatalog` read through the same per-window backend client. The
`PresetCatalogProvider` captures the selected task/session and draft identity,
validates scope before/after dispatch, and maps supported metadata into renderer
view models. The form owns one abortable request and a bounded per-harness draft
cache. Models load independently of a session runtime; changing a harness in the
creator does not persist the chat provider, select a model on a running agent or
start a conversation. Explicit retry refreshes the provider-owned model cache.

Create sends optional `save-preset.provider` plus the original chat's
`expectedProvider`, validates the selected catalog before saving/applying the
mix, and retains the existing stale/uncertain-write policy. Omitted `provider`
retains older callers' current-harness semantics. Engines without the capability
keep their locked creator rather than issuing unsupported reads.

## Reply changes

Completed replies supply file chips, counts and Review from bounded transcript
metadata. The default review compares worktree versions at the start and end of
the reply. It counts each changed path once, includes shell and manual edits, and
omits net-zero paths. The source control also opens successful **Provider edits**
and **Command observations** when available, even when the net diff is empty.
Provider edits show the tool ID. Command observations can include edits made by
another process during the window. Overlapping local windows with the same
verified transition show that diff once and retain both tool IDs. Older turns
keep their existing saved diffs and successful transcript-tool fallback.

`SessionChat.reviewRequested` carries the selected scope/task/session, stable
reply ID and optional file path. `MachineWorkspace` owns that selection and
projects `SessionChatReview` into the Changes panel. The named
`sessionChatChanges` operation reads only recorded reply changes, never arbitrary
filesystem paths. It validates task/session membership, file identity and revision.
Closing/hiding the panel, switching session or destroying its owner cancels reads;
late responses cannot update another selection. No mutations are retried.

Summaries include at most 200 file entries plus the full count. Reviews page
100 file records, render the existing 12-file window, and lazily read at most
three diffs concurrently. The backend coalesces and briefly retains one prepared
reply per feed, invalidated by transcript revisions, so scrolling does not reread
the complete provider history for each file. Saved captures load a compact
summary in transcript reads and fetch patches only when Review opens. Each
source has its own review revision. Content pages contain at most 400 lines / 128 KiB,
with bounded line text and explicit next/previous controls. The owner retains one
file page and up to sixteen file-content windows. Captured patches
are decoded linearly in the backend; native fallback computation is limited to
320 completed calls / 256 KiB, with individual inputs capped at 32,000 characters.
The panel can open a file in task Code. Use the same review in a standalone
window or switch to a Git comparison from the source selector. See the
[task changes review guide](../task-review/README.md).

`session-changes.mjs` verifies creation, exact file selection, Review via keyboard,
wide/compact panels, 1,001-file summaries, line pagination, errors and narrow
reduced-motion layouts in both themes through the production composition.


Codex file-change receipts distinguish whole-file add/delete content from update
patches. Native additions/deletions can place raw file text in a field named
`diff`; the presenter renders these as before/after diffs rather than assuming
prefixes already exist. History decoding adds `diffFormat: 'content'` when the
source explicitly supplies content, retaining the legacy diff text and avoiding
ambiguity when a newly added file is itself a patch document. Older receipts use
the change kind plus actual unified-hunk syntax. Empty files and missing inline
content stay distinct; display normalizes CRLF and removes one terminal split
sentinel without stripping meaningful spaces or blank lines.

Chat images use optional, bounded `SessionChatItem.media` references and the named
`sessionChatMedia` HTTP operation. Inline Codex/native/MCP previews stay at the
tool receipt's position in the work timeline, including results that arrive
after later messages. Authored Markdown images remain in their original message.
Both resolve through the selected-session media owner. Binary image data never
enters transcript text or triggers the raw output overflow control. Ordinary
shortened text keeps the full-content reader.

`SessionChatMedia` owns the newest 12 distinct media paths in the displayed
transcript, including its retained prompt and reply context. It preserves loaded
sources across paging, limits reads to three in flight and caps source data at
48 MiB. Evicted references cancel their reads, and replies are validated against
the current reference and selection. Loading/read/decode errors
are explicit. Leaving the session releases sources and queued work. Older engines
can omit media metadata. This slice supports PNG, JPEG, GIF and WebP; it does not
fetch external URLs or execute SVG/HTML.

Backend reads revalidate task/session/item membership and select a recorded
attachment ID rather than accepting arbitrary renderer paths. Referenced file
images must resolve inside the session workspace or, for Codex, its configured
`CODEX_HOME/generated_images` directory (`~/.codex/generated_images` by default).
Real paths, regular-file checks, signature validation and an 8 MiB byte limit
confine reads. Remote images use the scoped renderer HTTP client.
The desktop gateway adds credentials. Per-feed weak projection caches
avoid reparsing unchanged binary tool results during streaming polls.


## Sending files

Engines advertising `attachments` enable the dedicated paperclip (Cmd/Ctrl U),
multiple selection, file paste and file drop anywhere in the selected conversation.
The presentational Composer accepts controlled `attachments`, `attachmentsEnabled`,
`attachmentRemoved` and `attachmentRetry`; it emits browser Files through
`filesAttached`. Files-only sends are allowed once every upload is ready.
Unsupported engines and read-only/historical sessions keep uploads unavailable.

`SessionChatAttachments` owns a sequential upload worker, abortable FileReaders,
progress, explicit retries, cancellation and selection guards. Workspace-owned
`SessionChatDrafts` keeps the selected files while navigating; pending/failed sends
retain them with their text. Uploads never prompt the agent. The existing delivery
reconciliation looks up the submission ID and keeps the original attachment
references and mention chips for draft recovery during the window lifetime.
Reopening the app can recover submitted text. File and mention chips remain
window-local. Delivery checks never replay the prompt.

The `sessionChatUpload` HTTP method carries at most 512 KiB per chunk through the
existing per-window backend scope. The backend revalidates task/session membership
and active workspace ownership for each chunk. Exclusive private directories,
ordered offsets, non-following file opens, bounded writes and atomic publication
keep partial files out of the transcript. Pending uploads expire after ten minutes
or clean shutdown. Completed files remain in the engine's app-data directory at
`chat-attachments/<session>/<uuid>/<safe-name>` so queued prompts and reopened
history retain valid references. They are outside the checkout and git changes.
Completed uploads are retained even when removed from a draft: removal cannot
invalidate another queued/sent reference to the same file. Unsent drafts are kept
in memory for this workspace window, not across application restarts.

Limits are eight files, 20 MiB per file, 32 MiB per draft and 8 MiB of native
images per draft. PNG/JPEG/GIF/WebP bytes use native image input when the selected
harness supports it. Videos and other files are supplied as absolute local-file
references to the agent; processing depends on its model/tools. SVG, HTML and
other documents remain file cards and are never executed or embedded.

Provider history retains ordinary named Markdown links. Projection recognizes only
our private upload namespace, emits bounded image/video/file metadata, and avoids
duplicating provider-native image blocks. The transcript shows supplied images in
the existing accessible image viewer, videos in the existing recording player,
and documents as named cards with Copy path. A standalone Markdown embed such as
`![Walkthrough](artifacts/run.webm)` can also show a recording from the session
workspace in an agent reply. Media reads select a recorded item and attachment ID,
validate signatures, and confine recordings to the workspace or that session's
upload directory. Video data is limited to MP4/WebM/Ogg and 20 MiB per file. Codec
failures remain readable. The desktop CSP permits local data media.
On a Windows engine, slash-prefixed drive paths such as
`/C:/work/task/artifacts/preview.png` work in both chat file links and media embeds.
The engine resolves these paths against its own filesystem and applies the usual
Code or media access rules.

The preview adapter and `session-attachments.mjs` exercise native file selection,
DOM paste/drop, files-only sends, retry/removal, viewer focus, playback and both
themes/narrow reduced-motion states. Provider execution is covered by backend
regressions rather than sending a paid prompt during visual verification.

## Disconnected writing

Workspace-owned `SessionChatOutbox` keeps up to twenty unsent messages, answers,
approval responses and Stop intents with a main-owned journal (512,000 serialized action
characters total, 128,000 per action). Local waiting rows are separate from the
backend-accepted queue. Messages remain editable/removable before dispatch;
actionable decisions can be removed. A fresh membership/state read precedes each
first dispatch. Expired question/permission IDs and Stop for a different or
unidentified turn are rejected with “Nothing was sent.” Sending while a turn is
still active enters the backend's ordinary accepted queue.

The main process validates and atomically journals a sending claim before
dispatch. Interrupted or ambiguous prompt claims leave the dispatchable queue.
Automatic reads reconcile the exact request ID after a lost reply and after
reconnect. A scoped receipt removes an accepted item or exposes a deliberate
Retry for a rejected one. An unresolved message stays available separately under
Saved messages while later drafts and other queued messages can proceed.
Older interrupted claims without a receipt keep their text in the same
disclosure. Connection recovery releases stale reads and never dispatches those
claims. Waiting writing is retained per window and configured machine across
app restarts. SSH credential prompts remain outside the journal.

Stop, decision and settings actions have no prompt receipt. The selected chat
refreshes live controls after an interrupted command without replaying it or
asking for a draft decision. A stop can overlap a settings request. Each action
releases only its own busy state. On reconnect the outbox reads the conversation
before retiring interrupted control actions. Only never-dispatched items can run.

Draft text, files, mentions and in-flight actions share the retained entry
through a same-machine scope rebind. Late command results update their original
draft entry without overwriting another session. Local draft storage is
independent of the waiting-action journal. It cannot dispatch messages. The
workspace retains up to five recent transcript snapshots for immediate online
and offline navigation. Each snapshot uses the opening record budget and allows
up to 2 MiB more for state and leading prompt context. An oversized transcript
keeps its newest fitting suffix and an earlier-history cursor. Drafts retain
their separate twenty-entry cache and unresolved-write preservation policy.
Session reads pause on outage, Home, document hiding and disposal. Reconnect does
not replay prompts, upload mutations, settings or accepted queue operations.

A verified same-machine scope rebind keeps the conversation's `viewRevision`,
render identities and consumed cursor. The fresh request resumes incrementally
when that cursor remains valid; a backend reset can still request a bounded
replacement window. Earlier-history views stay on their loaded page until the
person chooses latest. Backend scopes continue to gate every platform operation;
they are not used as the UI's scroll/open lifetime. `session-reconnect-reading.mjs`
checks actual reading position and unread feedback through recovery.

During recovery, earlier local writing drains before a new direct submission can
overtake it. The input remains editable. A paused backend queue stays paused;
automatic delivery joins that queue instead of restarting the agent.

## Tool timeline and original content

The workspace also retains up to 64 verified long message bodies, with a combined
limit of two million UTF-16 code units. An exact content revision restores its text
immediately. A growing body can fetch just its suffix. The reader verifies the
assembled UTF-16LE SHA-256 revision before displaying the result and re-reads
from the inline prefix if the saved text changed. Unversioned legacy previews
continue through their original reader.

Message bodies render inline. The selected chat automatically fills in long
message text through bounded, cancellable content reads for its mounted window.
Rendered text updates the existing rows, while history, replay and work
disclosures retain their own cursors and identities.

Each activity section has its own recent-work budget. Running and unknown calls
stay visible, and a late result updates its original call and section. Paired
text-only results do not break adjacent reply blocks or interrupt newer
thinking. `session-tool-timeline.mjs` exercises these transitions, repeated and
interrupted disclosures, and full-output paging with
provider-shaped fixtures in the connected preview.

Shortened textual tool output can carry a receipt ID in `WorkStep.fullContent`.
The reader pages that output with existing machine scope checks, inert text and
cancellation on close/navigation.

## Visual element mentions

`stageBrowserContext` stages a picked element as a first-class attachment with its original browser crop. `SessionChatAttachments.addElement` assigns the lowest free pin (❶–❽) and `Composer.insertElement` places it at the caret; send rejects markers with no element. The additive `browserElements` chat and `elementSnapshots` browser capabilities preserve older hosts and gate the Composer pick entry points. See [capture, delivery and recovery](../../../../../docs/browser-element-mentions.md). Source hints remain optional.
