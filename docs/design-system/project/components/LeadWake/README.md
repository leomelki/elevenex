# LeadWake

What woke a lead, at the top of a **notable** update turn (one that created a decision, a plan, a goal-done record, a milestone or a failure). Silent update turns collapse into `LeadActivity` instead, which reuses these rows. Implementation: `apps/renderer/src/app/leads/activity/lead-wake.component.*`; plan §4.4.

A `surface-sunken` well under a small overline (“Update”, “3 updates”), one row per event, oldest first: the agent's tinted mark (or a quiet chat or hand mark for your own events), the task, what happened with its glyph, its clock time, and a two-line summary. Verbs: Reported, Asked (◇), Failed, Went quiet, Long command, You wrote, You answered, You decided, Given to the lead, You took it over, Started. A row with a report opens in place onto it (Markdown, its facts as pills: diff, tests, PR) with Open session.

**Provide:** `events: WakeEvent[]` (`{ id, kind, task: { taskId?, title }, sessionId?, agent?, summary, report?, facts?, at }`), `isNew`, `bare` (inside `LeadActivity`: no well, no overline), `idPrefix`. **Output:** `openSession(event)`.

- Do batch: events that arrive within a few seconds, or while the lead is busy, share one well.
- Don't render the agent's transcript: the summary is the report's first sentence; the rest is one click away.

**Motion:** arriving while you watch, it rises 6px and fades in (`dur-slow`); history never animates.
