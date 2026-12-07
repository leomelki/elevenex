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
| `decisions/`, `activity/` | Decision card, queue, Needs you, briefs; Activity line and wake rows (their own barrels, re-exported here) |

## Contracts worth knowing

- **One signal per row.** Rows show `entrySignal`/`leadSignal`; accessible names carry the words. Only the Needs you row is tinted. Ready for review (`stage: 'ready'`) is never Done.
- **Plan order is stable.** `LeadOutline` caps leads at 6 and entries at 5, reveals a selected item in place, and summarizes hidden rows with a combined signal. Released entries leave every lead surface. Supply `entries` for the open and selected leads, and the started tasks' `TaskOutline`s by task ID (the same objects `TaskList` renders).
- **Controlled disclosure.** Lead folds are an input (`folds`) with a `foldChange` output so the owner can persist them. Lead task groups fold to one row unless they hold the selection (the density budget); explicit choices go in `taskFolds` (a non-null `collapsedTasks` still decides every task, for older callers), and session disclosure mirrors `TaskList`.
- **Messages from LeadTasks** keep their draft while the owner reports `sending` or `{ error }` through `messageStates` (output `messageRequested`), and clear once the entry is removed.
- **Closed leads are read only.** `LeadHeader` takes `readOnly` (default `false`): the ⋯ menu offers only **Rules…**, and the Tasks panel control and progress toggle are hidden. The owner passes it for `state: 'closed'` leads, ignores any other header action for them, shows their archived chat with a disabled composer and the persisted autonomy, and opens no Tasks panel. Closed leads are listed by `leads/application/closed-leads.component.ts` inside the existing Closed view.
- **WorkStart** projects the composer so the draft survives mode switches; pass `[submitLabel]="workStartLabel(mode)"` to `ComposerComponent`.
- **Focus** never falls to `<body>`: when a focused lead row or task card leaves, focus moves to its neighbour or the section heading/summary.

## Preview and tests

- `/lead-components` (`preview/leads/lead-components-demo.*`, fixture `lead-components.fixture.ts`) exercises the outline with 40 leads across three projects, every entry state, the header and its menu, proposed and recorded plans, the Tasks view with message success/failure and take over, a stuck banner, and WorkStart in both modes.
- `/leads` composes the whole study, including decisions and activity.
- Specs: `lead-signal.spec.ts` and one spec per component in this folder.
