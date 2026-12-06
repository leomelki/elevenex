# LeadTasks (draft)

A lead's **Tasks** side view, the first `PanelTabs` tab when a lead or one of its tasks is open (Terminal and Browser follow, on the lead's read-only checkout). It is where you see how a goal is going without reading a chat.

1. **Summary**: one line, “4 tasks · 1 waiting on you · 1 working · 1 done · 1 next”, easing to each new count. No second progress bar: the header's shows while this is open.
2. **Waiting on you**: one `attention-soft` row per open decision of this lead (◆, the question, Decide →), opening it in Needs you.
3. **Tasks, in plan order**: one card each, never re-sorted by status. Top line: the agent's mark (tinted, 20px), the task, its state (“Working · 6m”, “Waiting on you”, “Asked the lead”, “Reported · 12m”, “Failed”, “Up next · after 1 and 2”). Then what it does now (live, one line) or what it reported (two lines), then branch, diff and PR in `mono-meta`. Planned tasks are outlined, not raised.

Hover or focus a card: Message, Take over and Stop take the state's place. Message opens a field under the card; its lead sees what you send. **Take over** makes the task yours: it leaves this list and the lead's sidebar group for your Tasks, with an Undo toast. Clicking a card opens its session; the open one is ringed in `accent`.

**Provide:** `lead`, `decisions`, `selectedTask`; `openTask(id)`, `openDecision(id)`, `messageSent({ taskId, text })`, `takeOver(taskId)`, `stop(taskId)`.

- Do keep the plan order: the tasks are a plan, not a leaderboard.
- Don't show agents' raw output here; the card's line is the agent's own latest sentence or its report's first line.
- Don't show tasks you took over: a task has one owner, and the sidebar says which.

**Motion:** state labels and lines swap with `EaseSwap`; a card's ring and border ease over `dur-slow`; the message field folds open.
