# LeadPlan (draft)

A lead's plan inside its reply: a raised card with “Plan · 3 tasks now, 1 after”, then one row per task: its number, title and one-line brief. In **Ask first** the header holds Change and **Start 3 tasks**. Once started, the card is a **record**: each row ends with a status glyph only (planned rows say what they wait for, a task you took over says “yours now”), and a row opens its task. The live detail lives in the Tasks side view and the sidebar, so the chat never repeats it.

**Provide:** `tasks`, `proposed`; `start()`, `changeRequested()`, `openTask(id)`.

- Do keep a plan to the tasks that can run now plus what follows; the lead re-plans in a later reply, with a new card, instead of editing history. A task you give the lead joins its plan as a new row (“Handed over by you: …”).
- Do give every planned task a brief a person can read: the agent's assignment comes from it.
- Don't add agent names or status words here: the Tasks side view carries them.
