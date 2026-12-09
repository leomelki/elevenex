# NeedsYouList

Everything waiting on you, across leads and your own tasks, in one sidebar list, oldest first. These are the **only tinted rows** in the sidebar (plan §4.1, §4.2, §9.3). Implementation: `apps/renderer/src/app/leads/decisions/needs-you-list.component.*` and the pure merge in `needs-you.ts`.

- **Heading**: NEEDS YOU with its count (rolling `Ticker` on `attention-soft`). It sticks at the top of the sidebar's scroll region while the rows pass beneath.
- **Rows** (two lines, the metrics of a `SessionRow` shortcut), by kind:
  - A lead decision: ◆ question, then `LeadMark` xs · lead · task (· lead didn't answer), with its age.
  - A question or failure in a session you drive: the real `SessionRow` with project · task.
  - A stuck lead: ✕ *Lead* stopped responding, then `LeadMark` xs · lead · “3 updates waiting”, on `danger-soft`.
- **Every item shows.** Nothing waiting on you hides behind “Show more”; the sidebar scrolls as one region.
- **Answered**: the row folds out (`Fold`, retained by `ListPresence`) while the count rolls. If it held focus, focus moves to the next row; if the list empties, `focusExit` asks the owner to move focus to the next sidebar section. Focus never falls to `<body>`.
- The list renders nothing when nothing waits. `TaskList` is given `attentionShortcuts: false` so it doesn't repeat these rows.

**Merge:** `deriveTaskAttention(tasks, { showProjects })` (tasks family) yields your sessions' asks; `mergeNeedsYou({ attention, attentionSince, decisions, stuck }, now)` returns `NeedsYouItem[]` with stable keys (`decision:<id>`, `attention:<task>:<session>`, `stuck:<lead>`), sorted by `since` with ties in source order. The owner records when it first saw each attention key; a missing one counts as now.

**Provide:** `items`, `selectedKey`, `now`. **Outputs:** `selected(item)`, `focusExit()`.

**Accessibility:** each custom row's name carries its kind, question, context and age (“Decision: Keep a shim?. Checkout revamp · Remove v1 coupons. 18 minutes ago”).
