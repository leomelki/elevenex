# Leads family

Presentational components and view models for leads (orchestrator agents). The interface says **Lead**; platform contracts say `orchestrator`. The product model is `docs/leads-orchestration-plan.md`; the design specs live in `docs/design-system/project/components/<Name>/README.md` and the brand book's Leads section.

Import from `leads/index.ts`. Components take readonly view models and emit typed intents. They never call the platform: stores and orchestration live in `leads/application/` (owned by the workspace integration), and feature containers apply intents, own busy/error state and reject stale replies.

## Layout

| Path | Owns |
| --- | --- |
| `lead.models.ts` | `LeadRowView`, `LeadEntryView` (independent facts: stage, execution, waiting on, unread), `LeadHeaderView`, `LeadTasksLead`, `LeadRef`, autonomy labels, `WorkMode`, `workStartLabel` |
| `lead-signal.ts` | Pure signal derivation: `entrySignal` (one signal per entry, plan §3.2), `leadSignal` (lead aggregate, §3.3), `combineSignals` for fold rows, `progressTone` |
| `lead-signal.component.ts` | `ex-lead-signal`: the decorative glyph and trailing words for a `LeadSignal` |
| `lead-mark.component.ts` | `ex-lead-mark`: the lead's identity tile (`xs`/`sm`/`md`/`lg`, `live`, `hue`) |
| `lead-outline.component.*` | `ex-lead-outline`: the sidebar's LEADS section; started entries render the real `TaskGroup` |
| `lead-header.component.*`, `lead-progress.component.ts` | `ex-lead-header`, `ex-lead-progress`: the lead view header and its plan-order pills |
| `lead-tasks.component.*` | `ex-lead-tasks`: the Tasks side view |
| `lead-plan.component.*` | `ex-lead-plan`: the plan card in a lead reply (proposal, then record) |
| `work-start.component.*` | `ex-work-start`: the New surface with the Task · Lead switch |
| `work-start-branch-menu.component.*` | `ex-work-start-branch-menu`: Task mode's branch trigger and anchored search dialog for the composer toolbar |
| `decisions/`, `activity/` | Decision card, queue, Needs you, briefs; Activity line, wake rows and the new-conversation divider (their own barrels, re-exported here) |

## Contracts worth knowing

- **Returning to a question.** `DecisionCard` and `DecisionQueue` accept an
  optional `initialDraft` and emit `draftChange` for unfinished answers. Only
  the same decision ID and version can reuse it. The connected store retains
  up to 64 drafts per workspace. Approval notes use the separate review
  binding and approval actions always require a fresh activation.
  Set the queue's `active` input to false while another view covers it so
  it keeps the draft without advancing or moving focus.

- **Needs you and desktop notifications.** Lead decisions appear in the queue, and new decisions can notify you while you're elsewhere. A failed lead shows its status and Retry in its conversation.
- **One signal per row.** Rows show `entrySignal`/`leadSignal`; accessible names carry the words. Only the Needs you row is tinted. Ready for review (`stage: 'ready'`) is never Done. An open lead with `goalCompleted` stays in the ordinary Leads list. Its completion check yields to live signals such as a working agent.
- **Plan order is stable, and nothing hides behind “Show more”.** `LeadOutline` shows every open lead and every open entry of an open lead; finished ones fold into “N done”. Its heading and an open lead's row stick while their rows pass beneath, inside the owner's one scroll region, and the folded heading carries the combined signal. With `hasMoreLeads`, a `ReachEnd` sentinel emits `moreLeadsRequested` as the end nears; pass `loadingMoreLeads` while that page reads. Released entries leave every lead surface. Supply `entries` for the open and selected leads, and the started tasks' `TaskOutline`s by task ID (the same objects `TaskList` renders).
- **Controlled disclosure.** Lead folds are an input (`folds`) with a `foldChange` output so the owner can persist them. Lead task groups fold to one row unless they hold the selection (the density budget); explicit choices go in `taskFolds` (a non-null `collapsedTasks` still decides every task, for older callers), and session disclosure mirrors `TaskList`.
- **LeadTasks states.** With no entries it explains the empty plan instead of a summary line; pass `loading` while the entries are still being read so an unknown plan never reads as empty. `LeadHeader` shows no `LeadProgress` until the plan has a task (released entries don't count).
- **Task actions.** Stopping an agent and taking over a task each open a confirmation in context. Escape cancels. A different lead, task, agent or ownership version invalidates the action. Taking over leaves running work in place and retains the ordinary move receipt.
- **Messages from LeadTasks** keep their draft while the owner reports `sending` or `{ error }` through `messageStates` (output `messageRequested`), and clear once the entry is removed.
- **Closed leads are read only.** `LeadHeader` takes `readOnly` (default `false`): the ⋯ menu offers only **Rules…**, and the Tasks panel control and progress toggle are hidden. The owner passes it for `state: 'closed'` leads, ignores any other header action for them, shows their archived chat with a disabled composer and the persisted autonomy, and opens no Tasks panel. Closed leads are listed by `leads/application/closed-leads.component.ts` inside the existing Closed view.
- **WorkStart** projects the ordinary `Composer` so the draft survives mode switches. Pass `[submitLabel]="workStartLabel(mode)"` with `[submitLabelVisible]="false"`: Send keeps its standard icon while its accessible name and tooltip say Start task / Start lead. The composer toolbar includes project and repository controls through `composerSettings`. Task mode adds `WorkStartBranchMenu` and the first-session agent picker. Lead mode uses the same agent picker for the lead's Codex model and supported settings, alongside Autonomy. The lead chat keeps these settings editable. While a start is in flight the owner passes `sending` and disables those controls. `notice` explains a Start that is unavailable, and `error` shows the failure with Retry.
- **WorkStartBranchMenu** opens an anchored, focus-trapped dialog (search combobox plus the shared `BranchPicker` rows). `opened` asks the owner for a fresh search; results are hidden while `loading`, and `error` offers Retry, which re-emits `searched(query)`. The new-branch row always leads an empty query, so an existing choice can always be undone, even when the draft yields no name (the platform names it then). Held branches stay visible and disabled. Arrows skip them, Enter picks, and Escape, a pick or a backdrop click closes the dialog and returns focus to the trigger.
- **Focus** never falls to `<body>`: when a focused lead row or task card leaves, focus moves to its neighbour or the section heading/summary. `LeadHeader.focusActions()` returns focus to ⋯; `LeadView` calls it when a settings strip opened from that menu closes (Escape, Cancel, Done or a saved change).
- **One row surface.** A lead's caption lives inside its `.lead-row` (under `.select`), so hover and selection cover chevron, mark, title and caption together. Capture selectors: `ex-lead-outline .lead-row.current`, `.lead-row .select[aria-current="true"] .caption`, `.lead-row .fold`, `.entries`.

## Preview and tests

The native capture scenario `scripts/desktop-capture/scenarios/lead-shortcuts.mjs` checks reply navigation, panel shortcuts, cancellation and the path from an update to its agent and back. The connected workspace at `/leads-workspace?leads=on&tools=1` exercises task cards, progress pills, plan rows, update rows and approval reviews against the same panel navigation used by the desktop.

Pass a scoped `TaskPeekProvider` through `peek` and handle `toolRequested` for direct access to a task's tools. A branch opens Code, a diff opens Changes and a PR with a valid web URL opens in the system browser. Visible cards show branch line totals and addresses or thumbnails of open browser pages. `LeadTasks.pageVersions` identifies page navigation that needs a fresh preview. Ready tasks offer **Review changes**. The title still opens the task conversation.

The expanded side panel can keep the plan beside a tool. In that layout the plan sets `inspect`, binds `inspectedTaskId` and handles `taskInspected` to change the tool's target while keeping the conversation open.

Progress pills open a preview on click or keyboard activation. The header shows up to six interactive pills and rolls remaining tasks into the overview control. The summary emits `tasksRequested`. On other task rows, dwell or focus shows a preview and Alt+Down moves into it. Escape returns focus to the trigger. Tool actions and file links carry the task ID independently of the currently selected chat.

An approval with a task ID exposes **View changes** when the owner enables `reviewAvailable`. Its `reviewRequested` output carries the decision, including its version. Bind `approvalNote`, `approvalNoteChange` and `reviewProgress` to share the note and viewed-file counts between the card and the diff.

The lead header's `repository` names the repository used by its tasks. A legacy
host can supply `checkout` to show the revision of its existing snapshot.
Supply `goalCompletion` for an open lead with a saved walkthrough. The badge
can show a local completion time or indicate follow-up work. At narrow widths
the badge keeps its main label and the panel toggle remains available.

- `/lead-components` (`preview/leads/lead-components-demo.*`, fixture `lead-components.fixture.ts`) exercises the outline with 40 leads across three projects, every entry state, the header and its menu, proposed and recorded plans, the Tasks view with message success/failure and take over, and WorkStart in both modes with the composer-toolbar controls. In its branch search, “slow” stays loading and “fail” returns an error; a draft containing “fail” shows the start error after a busy moment.
- `/leads` composes the whole study, including decisions and activity.
- `/leads-workspace?leads=on&completion=done` shows a completed goal in the connected workspace preview. Use `completion=follow-up` to show the same lead coordinating follow-up work.
- Specs: `lead-signal.spec.ts` and one spec per component in this folder.
