# DecisionCard

The one thing a lead asks you. One card, two mounts: inline in the lead's reply (`variant: 'inline'`) and alone in the queue (`variant: 'focus'`: larger question, the brief's excerpt open). An answer anywhere settles every mount; the owner's store drives the lifecycle and the card owns only the draft. Implementation: `apps/renderer/src/app/leads/decisions/decision-card.component.*`. This spec follows `docs/leads-orchestration-plan.md` §4.6.

**Draft**, top to bottom:
1. **Who and what waits**: ◆, the lead (`LeadMark` sm and its title, a link), “via” the agent's mark and its task (a link to the session at the turn that asked), “lead didn't answer” when Elevenex escalated it, then the age and “1 agent waits” (or “Nothing waits on it”).
2. **The question**, one line (`body` 600; `title` in focus). It is the card's accessible name and the queue's focus target.
3. **Its `Brief`**, when one exists.
4. **The answer controls for its kind**:

| Kind | Controls | Keys (card focused, not typing) |
| --- | --- | --- |
| `question` | A native radio group: each option with its consequence, the lead's pick marked “suggested” and never preselected, “Something else…” last as a field. Note, Next time let the lead decide these, Let the lead decide, Send (reads “Pick one” until there is a choice). | 1–9 pick, ↵ send, L let the lead decide |
| `approval` | The exact action and target in a well (“Merge #1931, #1932 into main · 41 files · checks passed”), Note, Decline and the action-named primary (“Merge 3 PRs”). No Let the lead decide, no rule. | 1 and 2 focus Approve and Decline; only activating a button answers. A `deliberate` approval (merge, force-push, delete on the default branch) shows no key on its primary. |
| `plan` | The proposed entries (number, title, one-line brief, “after 1 and 2”), Change and Start N tasks. | ↵ starts |
| `stuck` | As `question`, plus “Tell *lead* to retry” before Something else. | as `question` |

**Lifecycle** (the owner supplies `lifecycle`; without it the card derives Draft, Sent or Withdrawn from the decision's state):
- **Saving…**: the controls disable, Send reads “Sending…”, the card is `aria-busy`.
- **Error**: the draft stays as you left it, with an inline alert and **Retry**, which re-sends exactly the answer that failed.
- **Sent**: the card eases down to one line that records the exact choice: “✓ You chose **Remove it now** · Sent to Checkout revamp · Add a note”. Delegated: “Left to the lead: …”; with the rule: “It decides these next time · *scope*”; answered by the lead: “*Lead* decided …”.
- **Acted**: the line gains “· acted 2m ago”.
- **Conflict**: “Answered in another window: **Keep it behind a shim**”. No second answer is recorded and there is no Add a note.
- **Withdrawn**: “Withdrawn: you took *Remove v1 coupons* over”.
- There is no Undo. **Add a note** asks the owner to open the lead's composer with the decision quoted.

**Provide:** `decision: Decision`, `lifecycle: DecisionLifecycle | null`, `variant`, `now` (ms; ages stay consistent), `idPrefix` (distinct when the same decision is mounted twice). **Outputs:** `answer({ decisionId, draft: { choice, note, delegated, remember } })` where `choice` is the exact `DecisionChoice` (option id and label, custom text, approve/decline, start, retry); `openLead(id)`, `openSource({ taskId, sessionId })`, `openEvidence`, `openFile`, `openLink`, `addNote(id)`, `changePlan(id)`. The store adds `expectedVersion` and `requestId`. `focusQuestion()` moves focus to the question, or to the settled line.

- Do keep options to five or fewer, each with its consequence; the brief explains the situation, not the options again.
- Do write the question so it can be answered without the brief.
- Don't keep optional fields open: the note and the excerpt wait to be asked for.
- Don't use it for a session's own permissions: those stay `ApprovalCard`s in their session.

**Accessibility:** one polite status line announces Sending, Sent, Acted, Couldn't send, Answered in another window and Withdrawn; history renders without announcing. Focus never falls to `<body>`.

**Motion:** height eases with `AutoHeight` as it settles; the one-line result rises 4px and fades in; the note folds open. With reduced motion, states apply at once.
