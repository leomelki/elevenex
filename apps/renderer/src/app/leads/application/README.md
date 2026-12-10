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
- Each state is said once. A closed lead says so in its read-only composer; a
  stopped lead in its notice with Retry; startup in its startup panel. The line
  under the composer only says what a working lead does now.
- Closing a lead offers a choice only when tasks are still open (Make mine and
  close, Stop and close); otherwise it is one Close lead.
- After a task is taken over, its owner line offers Give back and the task
  header hides Give to a lead.

## Answer choice encoding

`decisionsAnswer.choice` is the exact option label for `question`/`stuck`
options, the typed text for “Something else”, and the reserved words
`approve`, `decline`, `start` and `retry` for those actions. Let the lead decide
without a pick sends an empty choice with `delegated: true`.

## Lead chat projection

The lead's conversation is the ordinary `SessionChat`. `LeadView` passes a
`LeadChatProjection` and two templates; Chat only places them
(`ChatExchange.projection`), so the conversation family never imports Leads.
Projection reads durable markers only (`SessionChatRecord.leadUpdate`,
`leadPlan`, `leadGoal`, carried on the turn's prompt so compact history keeps
them), never transcript text:

- consecutive settled `leadUpdate.notable === false` turns fold into one
  `LeadActivity` row; a live update stays in full until it settles;
- a notable update shows `LeadWake` in place of the update message, then the turn;
- `leadPlan` renders a `LeadPlan` record after its turn. Start and Change act
  through the plan decision, so decisions keep one interactive source;
- `leadGoal` renders the goal row and offers Close lead. The composer stays available for follow-ups. The header and sidebar read the first completion time from the lead summary, so the badge remains visible when the walkthrough scrolls away or follow-up work starts.
- `leadHandoff` is the latest explicit `show_user` destination on that turn. It carries an owned task, ownership version, a short label and either Browser or Changes. The card remains readable in history. Live handoffs can select a tool when the person has enabled Follow lead updates. Returning to history never replays a handoff.

Chats without these markers render exactly as before.

## Decisions in the lead's chat

Each decision has one interactive placement. A turn's prompt lists the
decisions it raised (`SessionChatRecord.leadDecisionIds`); the card renders
after the first visible turn that lists it. Decisions whose raising turn isn't
in the loaded window (or older engines without the marker) render above the
chat instead; an answer there keeps its one-line record for a few seconds, then
folds away, so settled decisions never stay pinned above the chat. While an inline card is scrolled out of view, a pinned
“N decisions waiting · Answer” line scrolls to it and focuses its question. A
decision that can't be loaded shows Try again. Approval copy uses the engine's
checked `approvalAction` (merge, force-push and delete are deliberate-only);
without it every approval is treated as deliberate.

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

- **Counts.** With Leads shown, `StatusSummary`'s attention is `LeadsWorkspace.needsYou().length`: your own sessions' asks, open decisions and failing leads without a lead-level stuck decision, each once. Led agents' routed questions are `queued` and never count. Rail badges come from the engine: `WorkspaceStore` adds `leadAttention: true` to every project read while Leads are shown (capability + opt-in + bridge), and the backend then excludes routed questions and adds open decisions and failing leads (`desktop-project-activity.ts`). Older engines and leads-off windows keep ordinary session attention.
- **Notifications** (plan §4.14, `LeadNotifier`). The first successful decisions and leads reads of a scope are a baseline; afterwards a decision that is new and not older than that baseline, or a lead whose health leaves `ok`, is reported through the optional `notifyLeadAttention(scope, notices)` bridge method — unless this window is focused and showing it (its queue item, or its lead, whose open decisions show above the chat). Main validates the typed notices, ignores a window whose scope moved on, shows each decision/lead failure once per machine across windows, and folds notices for one lead within 30 s into one quiet notification (`apps/desktop/src/lead-notifications/`). A click focuses the originating window and sends `leads:notification-activated`; `LeadNotifier` opens the decision (`LeadsStore.openDecision`) or the lead (`openLead`, switching project). Lead failures are observed from the loaded lead pages (the active project); a stuck lead's Elevenex-raised decision is reported from the cross-project decision queue.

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
