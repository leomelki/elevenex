# LeadOutline

The sidebar's **LEADS** section, between Needs you and your Tasks, shown when the project has at least one open lead. Implementation: `apps/renderer/src/app/leads/lead-outline.component.*`; product model: `docs/leads-orchestration-plan.md` §4.2.

- **Heading**: a foldable “LEADS” button with its count; the + (New lead · ⌘L) appears on hover and focus. The sidebar head's New stays the main way in. It **sticks** at the top of the sidebar's one scroll region while its leads pass beneath. **Folded**, it still carries the combined signal of every open lead (“◆ 2 · ⟳ 9 · •”, in its accessible name too), so folding loses no signal; folding from the stuck heading first brings the section's start to the top, so the heading stays where it was clicked.
- **A lead row is one line, 34px**: a chevron (folds, ▾ like a task row's), then one button holding `LeadMark` (`sm`, breathing only while the lead itself thinks), the goal (13.5 semibold, clipped) and the aggregate signal (`leadSignal`): ◆ N decisions → ✕ stopped responding → ⟳ N working → • new reply → “N PRs” → ✓ goal done. Its tooltip is “goal · caption”; its accessible name is the goal, the project (in All projects), the caption and the signal.
- **Open lead**: the caption folds in as a muted line under the title, **inside the row** (`EaseSwap` on change), so hover and the selected surface hold the chevron, mark, title and caption together; then its entries in **plan order**:
  - started entries are the standard `TaskGroup` (34px task row, sessions under it, the same disclosure as your Tasks), folded to that one row unless it holds the selection, so an open lead stays within the density budget;
  - planned, queued or starting entries without a task are light 28px rows: dashed ○, title, then “next”, “waits for *X*”, “waits for 2” or “queued · 6 of 6 running”; the brief is the tooltip;
  - every open entry shows; there is no “N more”: the sidebar scrolls as one, and the open lead's row sticks below the heading while its tasks pass beneath (their task headers stick below the row), so you always know whose tasks you are reading;
  - merged, closed and cancelled entries fold into “N done” at the end; released entries (taken over) are not shown.
- **Alignment**: one text column for the whole section. The chevron sits where a task row's does, the mark on the next column, and lead titles, task titles, planned titles and “N done” labels under a lead all start on the lead title's line; planned glyphs and fold chevrons sit in the task rows' chevron column.
- **Default open** while the lead or one of its tasks or sessions is selected; an explicit fold (the `folds` input) wins.
- **Every open lead shows**, in start order; nothing reorders on a status change. When the owner has more than one page, the next page loads as the end of the list nears (“Loading more leads…” while it reads); there is no button. Leads whose goal is `done` fold into “N done” at the end.

**Provide:** `leads: LeadRowView[]` (start order; supply `entries` at least for open and selected leads), `tasks: Map<taskId, TaskOutline>` (the outlines `TaskList` renders), `hasMoreLeads`, `loadingMoreLeads`, `selectedLead`, `selectedTask`, `selectedSession`, `reveal`, `showProjects`, `folds: Map<leadId, boolean>`, `taskFolds: Map<taskId, boolean>` (explicit task folds; others fold unless selected), `collapsedTasks` (older all-or-nothing control), `sessionDisclosures` (model), `sectionCollapsed`, `sessionCap`.
**Handle:** `leadSelected(id)`, `foldChange({ leadId, open })`, `sectionCollapsedChange(collapsed)`, `selectSession({ taskId, sessionId })`, `addSession(taskId)`, `moreSessionsRequested`, `emptyTaskRequested`, `taskCollapseChange`, `plannedSelected({ leadId, entryKey })`, `moreLeadsRequested()` (the end of the loaded page is near; coalesce duplicates), `newLead(origin)`.

**Keyboard and focus:** every row is a native button in DOM order. When the focused lead row leaves (closed, filtered), focus moves to the next lead, else the last one, else the heading; it never falls to `<body>`.

- Do keep captions to one line at 272px; they show only while open, so a folded section stays one line per lead.
- Don't tint lead or task rows: only the Needs you row is tinted.
- Don't list the lead's own sessions: the lead row is its conversation.

**Motion:** folds with `Fold` and `dur-glide`; the caption swaps with `EaseSwap`; counts roll with `Ticker`. Rows never animate position. Reduced motion: states apply at once.
