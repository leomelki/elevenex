# LeadWake (draft)

The first thing in a lead's turn that you didn't start: what woke it. A `surface-sunken` well under a small overline (“Update”, “3 updates”), one row per update, oldest first: the agent's tinted mark, the task, what happened (Reported, Asked, Failed, Went quiet, You wrote), its time, and a two-line summary. A row with a report opens in place onto it (Markdown, its facts as pills: diff, tests, PR) with Open session.

**Provide:** `events` (`[{ id, kind, task, agent, summary, report, facts, time }]`), `isNew`; `openSession(event)`.

- Do batch: updates that arrive within a few seconds, or while the lead is busy, share one well.
- Don't render the agent's transcript: the summary is the report's first sentence; the rest is one click away.

**Motion:** arriving while you watch, it rises 6px and fades in (`dur-slow`); history never animates.
