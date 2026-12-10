# DecisionQueue

Needs you, one item at a time, in the main area (⌘I, or a click on a Needs you row). It walks **every** Needs you item in sidebar order, so there is one keyboard path through everything waiting on you. Implementation: `apps/renderer/src/app/leads/decisions/decision-queue.component.*`; plan §4.6.

- **Bar** (47px, sticky): ◆ Needs you · 2 of 5, then Previous (K) and Next (J).
- **A lead decision**: `DecisionCard` in `focus`, then the links Open *lead* · Open *source session*. While the owner loads the full decision it shows the question over a skeleton; a load error shows Retry.
- **A question in your own session**: the session's own card, projected by the owner as `[exQueueSessionCard]` with `sessionCard: true`. Otherwise the fallback shows the question and **Open session ↵**; it is never a dead end.
- **A stuck lead**: ✕ *Lead* stopped responding (or Updates can't reach *Lead*), what is kept (“Nothing is lost.”), Open lead and **Retry** (or Retry delivery).
- **Moving on**: once the shown decision is Sent, Acted, Conflict or Withdrawn, or the shown item leaves the list, the queue keeps it on screen for about a second (`QUEUE_SETTLE_MS`), then moves to the next item, focuses its question and announces “3 of 5: *question*”. The owner may drop an answered item from `items` at once; the queue retains it.
- **Empty**: “Nothing waiting on you”, with what is still running (“37 leads, 74 agents working”).

**Provide:** `items: NeedsYouItem[]` (from `mergeNeedsYou`), `currentKey` (null shows the first), `decision` (the full current decision), `decisionLoading`, `decisionError`, `lifecycle`, `runningSummary`, `sessionCard`, `now`. **Outputs:** `currentChange(key | null)`, `answer`, `openLead`, `openSession({ taskId, sessionId })`, `retryLead(leadId)`, `retryDecision(id)`, `addNote`, `openEvidence`, `openFile`, `openLink`, `changePlan`.

**Keys:** J/K next and previous whenever no text field has focus; the focused card owns 1–9, ↵ and L; ↵ on the session fallback opens the session. Merge approvals never answer with ↵.

**Motion:** the card's own settle; nothing slides between items. With reduced motion, states apply at once.
