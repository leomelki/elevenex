# LeadPlan

A lead's plan, inside the reply that proposes it. Implementation: `apps/renderer/src/app/leads/lead-plan.component.*`; plan §4.4.

A raised card: “Plan · 2 tasks now, 1 after”, then one row per entry: its number, title, one-line brief and its dependencies by number (“after 1 and 2”). A task you gave the lead appears as “Given by you: *title*”.

- **Proposed** (Ask first): the header holds Change and **Start N tasks**; `starting` disables both and reads “Starting…”. Rows don't open anything yet.
- **Started**: the card is a **record**. It carries no live status glyphs or status words; a row whose entry has a task opens it (a native button named “Open 1. *title*, *brief*, *after …*”). Re-planning adds a new card in a later reply; history is never edited.

**Provide:** `entries: LeadEntryView[]`, `proposed`, `starting`.
**Handle:** `start()`, `changeRequested()`, `openTask(taskId)`.

- Do give every entry a brief a person can read: the agent's assignment comes from it.
- Don't add agent names or status here: the sidebar and the Tasks side view carry them.
