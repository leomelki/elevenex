# Workspace Overview

The connected machine supplies one `WorkspaceOverviewStore` per window. Mount
`ex-workspace-overview` in the main region while `WorkspaceStore.overviewOpen()`
is true. The shell owns the previous conversation, tools, navigation history and
destination checks. The view takes `resumeLabel` (empty hides Resume), `busy`
and `error` for navigation. It emits `resumeRequested` and
`openRequested({ scopeId, destination })`. A row only asks the shell to reveal
existing work. The original conversation, decision or review owns the action and
its read position.

## Reading and navigation

- Needs you prioritizes human requests. A question and running work can coexist.
  A decision and a result from the same Lead have different keys. Ready tasks
  count separately from completed tasks. An unseen reply does not imply a
  reviewable branch or a completed goal.
- Results, In progress and Recent share the same project and name filters.
  The project selector includes loaded project names and projects on the current
  page. Search covers names across pages on a capable engine. It does not read
  transcripts. Selecting a project here leaves the sidebar scope unchanged.
- The summary displays up to four rows per section, or six while searching.
  **Show all** requests a single section in pages of 24. A trailing `+` on a
  count denotes a lower bound. Only the server cursor enables Next.
- Search takes focus on first entry. Down enters the list. Up and Down move
  among rows, Home and End reach the first and last, and the native button
  responds to Enter or Space. Escape clears a search. Back restores the
  filters, page, scroll offset and row, with the nearest row as a fallback.

## Lifetime and compatibility

The store watches existing workspace and Lead revisions while visible.
It coalesces changes during a read and rejects old results after a filter,
lease, visibility or workspace change. A refresh failure keeps the last page
with a retry notice. A reordered page waits while the pointer is over the rows.
The store keeps only the current page, at most one deferred update, and a
bounded history of cursors. It does not maintain a second event subscription.

The optional `workspaceWorkOverview` bridge operation requires the engine's
`work` capability. The device's Leads setting controls inclusion of Lead data.
Older engines use the labelled loaded-work view from `loaded-work.ts`, limited
to existing navigation windows and their names. It performs no extra task,
conversation or repository reads. It cannot provide machine-wide totals or
supply timestamps that those windows lack. It lists dated requests oldest
first, followed by undated requests, then failures. A loaded Lead can still be
working while a decision is open. The machine-wide view preserves the engine's
ordering and opaque cursors.

The connected preview at `/leads-workspace?leads=on&journey=1` uses the real
shell. The `project-journey` and `project-journey-edges` desktop capture
scenarios exercise cross-project questions, review, resumption, narrow
layouts and older engines.
