# LeadTasks

A lead's **Tasks** side view, the first `PanelTabs` tab for a lead or any of its tasks (Terminal and Browser follow, on the lead's read-only checkout). It opens with the lead at 1280px and wider; otherwise `LeadProgress` opens it. Implementation: `apps/renderer/src/app/leads/lead-tasks.component.*`; plan §4.5 and §4.9.

1. **Summary**: one line of count nouns, “5 tasks · 1 waiting on you · 2 working · 1 ready · 1 next” (a zero part is omitted).
2. **Stuck or failed lead**: a banner above the cards, “*Checkout revamp* stopped responding at 14:02”, with **Retry**.
3. **Cards, in plan order** (never re-sorted, no separate waiting strip). Top line: the agent's mark (or the plan number before an agent exists), the title and the state in words with its glyph: “Working · 6m”, “Running `pnpm test` · 22m”, “Quiet · 14m · nothing running”, “Waiting on you”, “Asked the lead”, “Reported · 12m”, “Ready for review · #1931”, “Merged”, “Failed · Retry?”, “Queued · 6 of 6 running”, “Up next · after 1 and 2”. Then the live line (the agent's latest sentence or the report's first line; a failure shows its error's first line), then branch, diff and PR in `mono-meta`. Planned cards are outlined and cannot be opened.

**Actions**: hover or focus a started card and its actions replace the state: **Decide →** (waiting on you), Message (labelled “Message to retry” on a failed task), **Take over**, and Stop (running, quiet or asked its lead). Message opens a field under the card; Enter sends, Escape closes and returns focus to Message. Its hint says the lead sees it too. Clicking a card opens its session; the open one is ringed in `accent`.

**Provide:** `lead: LeadTasksLead` (`id`, `title`, `health`, `stoppedAt?`), `entries: LeadEntryView[]` (plan order; released entries are left out), `selectedTask` (task ID), `messageStates: Map<taskId, 'sending' | { error }>`.
**Handle:** `openTask(taskId)`, `openDecision(entryKey)`, `messageRequested({ taskId, text })`, `takeOver(taskId)`, `stopRequested(taskId)`, `retryLead()`.

**Message lifecycle:** set `sending` synchronously in the `messageRequested` handler; the field turns read-only and busy and keeps the draft. Remove the entry when delivered: the draft clears and the field folds. Set `{ error }` on failure: the draft stays and the hint offers ↵ to retry. An owner that tracks nothing gets an immediate clear.

**Focus:** a card that leaves (taken over) passes focus to the next card's open button, else the last card, else the summary; never `<body>`.

- Don't show agents' raw output; the card's line is a sentence.
- Don't show tasks you took over: a task has one owner, and the sidebar says which.

**Motion:** states and lines swap with `EaseSwap`; the ring eases over `dur-slow`; the message field folds. Reduced motion: states apply at once.
