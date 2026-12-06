# LeadOutline (draft)

The sidebar's LEADS section, above the tasks: every lead as a group, like a task, whose rows are the tasks it started.

- **The lead row** (two lines): `LeadMark`, the goal in 13.5 semibold, the signal (`TaskSignal`: ◆ N for decisions, ⟳ N for working agents, the count when folded, or a new-reply dot), then one `ink-muted` caption saying what it does now (“1 decision · 1 working”, “Planning the work”, “3 PRs ready”). The caption eases to each new state; it never turns amber: the ◆ already says it.
- **Its tasks** fold under a guide line from the mark: open while the lead or one of its tasks is selected, folded otherwise (the chevron toggles; your fold wins). Each is a 28px row: `StageGlyph`, title, one trailing item: time while working, “you” (◆, on `attention-soft`), “lead” (outlined diamond: asked its lead), the PR once done, “next” when planned.
- **A task has one owner, and its place says which.** A lead's tasks show only here, never again in your Tasks below. Take over moves a task to your Tasks; Give to a lead (the task's actions menu, or dragging it onto a lead row) moves it under the lead. Both confirm with an Undo toast. Closing a lead asks what to do with its open tasks: stop them, or make them yours.

**Provide:** `leads` (`[{ id, title, project, status, line, decisions, tasks: [{ id, title, status, planned, askedLead, time, pr }] }]`), `selectedLead`, `selectedTask`, `showProjects`; `selectLead(id)`, `selectTask({ leadId, taskId })`, `newLead(origin)` (the heading's +, shown on hover or focus: the sidebar head's New is the main way in). Tasks marked `released` are filtered out.

- Do keep leads in the order they started; nothing moves when a status changes.
- Do keep captions short enough for one line at 272px.
- Don't list a lead's sessions here: its conversation is the row itself, and its agents' sessions open from their task rows.

**Motion:** folds with `Fold`; the caption swaps with `EaseSwap`; new leads grow in like new tasks.
