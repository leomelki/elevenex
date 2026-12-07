# LeadActivity

Consecutive **silent** update turns in a lead's chat, collapsed to one line so the chat never floods with wake-ups. Implementation: `apps/renderer/src/app/leads/activity/lead-activity.component.*`; plan §4.4 and §9.5.

- **The line**: ◌ (a dotted ring), “4 updates · Answered 2 · Started 1 · last 3m ago” and a chevron, as a quiet pill button with `aria-expanded`. Its accessible name reads “4 updates the lead handled, Answered 2, Started 1, last 3m ago”.
- **Opened**, in place: each update's `LeadWake` rows (bare), then the lead's one-line answer, separated by hairlines in one `surface-sunken` well.
- **Grouping is the owner's**: the backend marks update-started turns (`startedBy.kind = 'update'`, `notable`). Consecutive non-notable turns form one line; a user turn or a notable turn closes it, and a notable turn renders in full as `LeadWake` and the turn. The renderer never guesses from text.

**Provide:** `updates: LeadActivityUpdate[]` (`{ id, events, answer, actions?: ('answered' | 'started' | 'messaged' | 'stopped' | 'merged' | 'wrote_brief')[], at }`, oldest first; append as updates arrive), `now`, `isNew`, `idPrefix`. **Output:** `openSession(event)`.

**Motion:** the count rolls with `Ticker` as updates arrive and the line itself never moves; it opens with `Fold`. Arriving while you watch, the line rises 4px once. With reduced motion, nothing rises.
