# Leads application layer

Feature orchestration for Leads inside the connected workspace. The lead
family's presentational components (`../`, `../decisions`, `../activity`)
receive readonly views from here; nothing in this folder renders platform
data without mapping it first, and no presentational component calls the
bridge. See `docs/leads-orchestration-plan.md` §8–9 for the product contract.

## Visibility gate

Lead surfaces appear only when all of these hold:

- the device preference `elevenex.leads.enabled` is on (`LeadsPreferenceService`,
  default off, toggled in Project settings → Tasks → Leads);
- the engine advertises `WorkspaceRevision.leads` (`WorkspaceStore.leadsAvailable`);
- the desktop exposes the optional `leadsList` bridge method.

With Leads hidden, `TaskList` keeps its own attention shortcuts and the header
**+** opens the ordinary New task dialog. The task record's owner determines
whether a task appears in your list, including while its lead page is loading,
unavailable, or hidden by the device preference.

When Leads are visible, the sidebar **+** opens Work Start with **Lead**
selected. The **Task** tab and the New task shortcut still open Task mode.

Sidebar selection follows the main area across open and closed leads and task
sessions. Opening a lead keeps the previous session available to resume and
clears its row highlight. Selecting a session opens its chat.

## Owners

| Module | Owns |
| --- | --- |
| `leads-client.ts` | One named call per operation on the scope that supplied its IDs; missing methods are `unavailable`, thrown IPC failures are `outcome-unknown`. |
| `LeadsStore` | Bounded lead summary pages per project, detail for visible/selected leads only (max 8), sidebar folds, main-area view (`lead`/`queue`/`start`), versioned lead edits, ownership moves and receipts, agent messages, rules. |
| `DecisionsStore` | Open decision pages, side cache for settled/focused decisions, brief LRU, per-decision answer lifecycle (`saving → sent → acted`, `error`, `conflict`, `withdrawn`). |
| `LeadsWorkspace` | Pure derivations: your tasks vs led tasks, lead rows, header view, merged Needs you list, a 30 s clock. |
| `WorkStartController` | The shared Task and Lead draft, launch project and repository, branch search, harness choice and start requests. |
| `WorkStartAgent` | The session composer’s agent picker configuration before a session exists. Reads the machine’s default and per-harness catalogs, then keeps per-harness choices within the scoped draft. |
| `WorkStartView` | Composes `WorkStart`, the ordinary `Composer` and its toolbar controls over `WorkStartController`; activates the controller for its lifetime. |
| `lead-views.ts` | Pure mapping from `@elevenex/shared` lead records to the family view models. |
| `*.component.ts` | Containers composing the family components into the sidebar, main area, side panel, task header and toasts. |

All four injectables are provided by `MachineWorkspaceComponent`, so each
connected workspace (window) has its own instances and cleans them up with it.

## Data flow and recovery

- Reads carry the scope and a generation; a reply for an older scope, project
  or detail request is dropped. Detail reads are coalesced per lead.
- The last successful lead pages and visible plans stay available during a
  disconnect. The workspace confirms Leads support on the new lease before
  issuing requests. Reconnects revalidate the cached window even at the same
  revision. Live updates use `WorkspaceRevision.leadsRevision` and its deltas.
- A task keeps its displayed owner until a move receipt or a fresh task record
  confirms the ownership change.
- Mutations are never replayed. Lead edits send the lead's `version`; an
  unknown outcome sets `uncertain` and the view offers **Check now**
  (`reconcile()`), never a blind retry.
- `leadsCreate`, `tasksCreateWithSession` and `decisionsAnswer` reuse their
  request ID when the same draft is retried, so an unconfirmed start or answer
  is never recorded twice. An unconfirmed answer is first reconciled with
  `decisionsGet`.
- Work Start reads the launch project's bounded repository page when the
  composer is open. In All projects the project choice applies to the launch.
  The branch picker requests a bounded search for the selected repository and
  submits the chosen full ref when the engine supplies one. A new task uses
  the repository's configured base when available.
- Lead startup displays the saved goal, laid out as the chat will be, while the
  lead's agent starts in the lead directory. Its copy names what happens, not the engine.
  The optional `startup` field also supports Git preparation steps from older
  engines. Chat opens after Codex accepts the initial goal. Startup continues
  when the user switches views.
- Task and Lead mode apply the draft's harness, model and supported settings to
  their respective conversations. Lead mode prefers the machine default when
  advertised as a host and uses Codex on older engines. The harness is fixed
  after launch. The composer shows the default harness for assigned tasks,
  which the lead can override through `set_plan` or `start_tasks`.
- Ownership moves expect the task's ownership version. The override is shown
  at once and retired when the task window reports that version; a failure
  rolls it back. Undo is offered only while the version is unchanged; otherwise
  the receipt offers **Give back**.

## Lead view layout

- A lead's conversation and its side-panel target have independent selection.
  The Tasks view keeps its lead's detail loaded with `LeadsStore.watchDetail`.
  Card facts, progress previews and update rows send task-scoped navigation
  through `PanelToolIntents`. The queue opens a task's branch changes beside
  a selected approval. The card and diff share the current version's note.
- The project control opens a bounded list of leads across projects and the current lead’s agents. An explicit lead choice skips automatic restoration of the destination project’s last coding session. The agent owner line links back to its lead.
- Replies focuses a full rendered answer in the loaded conversation window. The standard history controls load older turns. Review, Code, Previews and Artefacts use the existing task-panel routes without moving the selected conversation.
- `LeadStatus` expands in place to show the original goal, work in progress,
  the latest public message and the saved walkthrough when available. It uses
  optional facts on the selected detail. A completion remains readable while
  follow-up work runs. A simple chat with the full goal as its title can omit
  this row. The Tasks panel can render a selected detail outside the sidebar page.
- Public messages and walkthroughs use `LeadPublicContent` for copying and for
  opening scoped artefacts and validated web links. The summary never reads
  provider history, worker transcripts or side questions.
- Closing a lead offers a choice only when tasks are still open (Make mine and
  close, Stop and close); otherwise it is one Close lead.
- After a task is taken over, its owner line offers Give back and the task
  header hides Give to a lead.

## Answer choice encoding

`decisionsAnswer.choice` is the exact option label for `question`/`stuck`
options, the typed text for “Something else”, and the reserved words
`approve`, `decline`, `start` and `retry` for those actions. Let the lead decide
without a pick sends an empty choice with `delegated: true`.

## Lead messages

When the selected detail advertises `threadedMessages` and all three named
bridge calls exist, `LeadView` opens `LeadFeed`. **Messages** shows published
roots, **Threads** lists active discussions with unread ones first on each
loaded page, and **Side questions** keeps isolated questions and their replies
separate. Side writing requires the engine's `sideAvailable` capability.
**Activity** opens the agent history and its settings without a second message
input. Return to Messages to write. A decision note returns there automatically.
Only explicitly starting a new conversation opens the handover editor.
Earlier conversations remain read only. Older engines open the
agent conversation directly.

`LeadFeedStore` belongs to the machine workspace. In-memory drafts and pending
receipts are independent per lead, lane and root. They survive navigation and
lease renewal in the same workspace and clear when its identity resets.
Each submission has a request ID. Retry after an IPC failure keeps that ID.
For a confirmed failure without a response link, **Send again** creates
a new post in the same lane. The original and any draft stay intact.
**Copy to draft** allows edits.
See [side question setup](../../../../../../docs/lead-side-questions.md) for
provider requirements and separate Codex API billing. Reconnecting
refreshes visible pages without replaying writes. The store uses the returned
`nextBefore` cursor, including for threads ordered by last reply. Each pane
retains at most 100 messages. Older history beyond this window pauses following
until **Latest**. Only visible foreground panes at the live edge mark messages
read. Opening the thread index never acknowledges individual replies.

`LeadDelivery` shows the receipt for one public user message. A saved post can
still be waiting on an earlier reply. An accepted post has reached the Lead.
Only the message's own
active phase can show work in progress. One explicitly published milestone
can change in place. It is plain text and disappears when the active phase
ends. Syncing still means the Lead received the message. An older host that
only reports acceptance cannot establish which turn is currently working.
The separate Lead task links and latest public update describe the whole
Lead. Agent reports, host commentary and side questions never supply a
message's milestone.

An anchored public window with pending work refreshes up to its saved tail.
**Check status** reads one matching message in its original lane with an
exclusive cursor. The store verifies the lease, Lead, root, author, message
and request identity before updating the receipt. An uncertain public post
can open **View activity** for its verified current host. Older hosts without
that link offer **Current activity**. Side questions keep their separate
**Check delivery** action. Checking never resends, changes the draft or
opens a new conversation.

### Sending and finding replies

Each composer has one action, **Send** in Messages or **Reply** in a thread.
Enter submits the draft even while the Lead is working. There is no scheduling
choice. The engine receives a request ID, the text and the selected lane.
Each reply stays in the conversation where the person wrote the original.
The Lead can answer messages in a different order from when they were sent.

A public answer with a response link shows **In reply to** and a short excerpt
when its source is loaded, or **View message** otherwise. **View reply** on a
completed post goes to its exact answer, independent of later replies. Both
directions verify the Lead, lane and linked message IDs. Older engines can
omit links. The renderer never guesses a pairing from the order or timestamps.
A linked task can open its agent only when the current plan still contains it.

The connected `/leads-workspace?leads=on&delivery=1` preview uses isolated
transport for the message, delivery and same-thread reply scenarios.

`LeadFeedStore` remembers up to 64 Lead visits in this workspace. Switching
back restores the lane, open thread, first visible message and its pixel offset,
focused control and draft selection. This state is in memory and clears on a
workspace identity change. A fresh public message destination takes priority
once. Its scope, Lead, root, side flag and exact message ID must match. A stale
target offers recovery without moving to a neighbouring answer. Reading an
anchored page pauses following until **Latest**. The store saves the tail
cursor and window size to recover older content in a bounded read.

`LeadFeedPane` owns its scroll and writing controls. At 820 px of available
conversation width the reply pane fits beside the list. In smaller spaces Back
and Escape restore the original location. The Tasks and tools panel keeps its
own target. Use `/leads-workspace?leads=on&threads=1&tools=1` for the connected
preview and append `&side=off` for the unavailable state. The desktop scenario
`lead-threads.mjs` exercises both layouts and the isolated preview bridge.

## Agent activity and legacy chat projection

The full agent conversation uses `SessionChat`. `LeadView` passes a
`LeadChatProjection` and two templates; Chat only places them
(`ChatExchange.projection`), so the conversation family never imports Leads.
Projection reads durable markers only (`SessionChatRecord.leadUpdate`,
`leadPlan`, `leadGoal`, carried on the turn's prompt so compact history keeps
them), never transcript text:

- Routine settled updates without a delivered answer fold into one `LeadActivity` row. Live updates, reports, questions, failures and handoffs stay in the conversation.
- Final and unclassified answers remain full Markdown replies. The provider phase distinguishes progress from final text. If a single lead turn contains multiple separate final spans, the backend uses its bounded raw window to retain them. The projection preserves them in the answer, so they also survive copying and reloading.
- Lead work starts collapsed. Its public operation labels and statuses exclude reasoning, internal messages, tool arguments and raw responses. The turn navigator uses public titles and skips hidden entries.
- `leadPlan` renders a `LeadPlan` record after its turn. Start and Change act
  through the plan decision, so decisions keep one interactive source;
- `leadGoal` renders the goal row and offers Close lead. The composer stays available for follow-ups. The header and sidebar read the first completion time from the lead summary, so the badge remains visible when the walkthrough scrolls away or follow-up work starts.
- `leadHandoff` is the latest explicit `show_user` destination on that turn. It carries an owned task, ownership version, a short label and either Browser or Changes. The card remains readable in history. Live handoffs can select a tool when the person has enabled Follow lead updates. Returning to history never replays a handoff.

Coding sessions outside the lead view keep the ordinary conversation projection.

On a machine with artefact support, links in lead chat open the saved revision
from the lead's workspace or a task in its plan. The Artefacts panel targets the
linked task while the lead conversation stays selected. The same links can be
opened from a closed lead while the saved artefacts are still available.

## Continuing in a new conversation

A lead's harness is fixed for its conversation, and a long conversation fills
the agent's context. The lead can continue in a new conversation while keeping
its plan, tasks, decisions, rules and settings. Everything happens in the
ordinary lead chat; the header menus are not involved.

- **Start.** The composer agent menu's **Fork to…** (the design system's harness
  chooser once the harness is fixed) and its **Compact** action, once the context
  is 75% full, emit `continuationIntent` `open`. `LeadView` then passes a
  `HostContinuation` to `SessionChat`: a line above the same composer says the
  next message starts a new conversation, with **Cancel** and **Start now**. The
  agent chip unlocks its harness rail and shows the next agent, read from the
  Work Start agent catalog and starting from the lead's current agent. Send (or
  Start now with the draft) emits `start` with the message instead of sending
  it here; a failed start puts the message back in the composer.
- **Engine.** `leadsNewConversation` creates the conversation in the lead's
  directory, points the lead and its undelivered updates at it, archives the
  earlier conversation (stopping a running turn) and restarts the lead's launch.
  The first prompt carries a hand-over to `lead_board`, the message and a session
  mention of the earlier conversation (a compact snapshot and transcript export).
  While it starts, the view shows **Starting a new conversation**
  (`LeadDetail.continuing`); a failure shows the ordinary notice with Retry.
- **In chat.** That turn carries the durable `leadContinuation` marker. The
  projection replaces the hand-over prompt with `LeadContinuation`: a **New
  conversation** divider, **View earlier conversation**, and the message as the
  person's ordinary bubble. The earlier conversation opens read only in the same
  view, with **Back to current conversation** above it; its own divider leads
  further back.
- **Compatibility.** The actions appear only when the desktop exposes
  `leadsNewConversation` and the lead's detail reports `newConversation`. An
  unconfirmed request is reconciled with **Check now** and never repeated.

## Decisions in the lead's chat

Each decision has one interactive placement. A turn's prompt lists the
decisions it raised (`SessionChatRecord.leadDecisionIds`); the card renders
after the first visible turn that lists it. **Needs you** names the oldest
question. **Next decision** cycles through the loaded questions for this Lead.
Opening one focuses its existing card or expands the card above the chat if
the source is outside the window. Escape closes this disclosure and restores
focus. The store reads a separate bounded Lead page when the global queue has
only some of the questions. A queue link resolves its exact ID even when the
item falls outside the global page. Missing records offer Retry. The queue
pauses focus, automatic review and advancement while Overview covers it.
Approval copy uses the engine's
checked `approvalAction` (merge, force-push and delete are deliberate-only);
without it every approval is treated as deliberate.

The decision and its diff share the approval control, note and version. Deliberate operations require a separate confirmation. Cancel gets initial focus, Escape returns to the action and editing the note or changing the target invalidates confirmation. A mismatch between the reviewed head and the requested commit blocks approval. Number keys only focus approval choices. L focuses delegation for ordinary questions. Plan start requires activation of its button.
File evidence uses a repository-relative path in the source task. Artefact evidence must name that same task in a valid Elevenex link. No evidence selection submits an answer.

## Ownership in task views

Led sessions report `waitingOn: 'lead'`; their rows use the queued glyph with
“Asked its lead” and never count as your attention. In a led session the
question card stays answerable under “X is on it · you can still answer here”
(or “X brought this to you as a decision · Open decision” once escalated), and
the composer says “X sees what you send here”. The owner line above a led
task's chat offers Take over; afterwards it keeps “Yours now · Give back”
until ownership changes again. Your own ready tasks get “Give to a lead” in the
task header. A led task's side panel starts on its lead's Tasks view and
restores its last tool on return. Quiet agents and long commands
keep the running glyph with “quiet 14m” or “pnpm test · 22m”.

## Attention counts and notifications

- **Counts.** The workspace counts each session request and open decision once. Project badges use the engine’s lead-aware counts when Leads are enabled. A question routed to a lead enters Needs you when it is escalated.
- **Notifications.** The first decision page establishes a baseline. Newly arriving decisions can notify the user while the focused window is elsewhere. Desktop main deduplicates by decision and machine, groups updates for each lead within 30 seconds, and opens the decision on click. Older health notices are accepted by the bridge and ignored.

## Closed leads

Closed leads live in the existing Closed view, behind the same opt-in. While
that view is open, the store reads `leadsList({ state: 'closed' })` in bounded
pages (newest closed first) into a list kept apart from the open window; leaving
the view drops it and reopening reads a fresh first page. A closed lead opens in
the ordinary lead view, read only: its archived chat (same session IDs) has a
disabled composer, header actions and rule revocation are ignored, the plan has
no Start, and there is no Tasks panel. A lead closed before its conversation
started says so instead of showing a chat.

## Known limits

- Focus and live-region announcements for every move follow plan §4.12 where
  implemented here; notifications (§4.14) are owned by `lead-notifier.ts`.
