# DecisionCard (draft)

The question a lead brings you. One card, three places: inline in the lead's reply, alone in Needs you (`variant: 'focus'`, larger question), and as the answered state of the agent's own question card. An answer anywhere settles all of them. The brief's excerpt is always on demand.

Top to bottom:
1. **Who and what waits**: ◆, the lead (a link to it), “via” the agent's mark and its task, then the age and “1 agent waits” (or “Nothing waits on it”).
2. **The question**, one line (`body` 600; `title` in focus).
3. **Its `Brief`.**
4. **Options**, radio rows as in `QuestionCard`: label, what it changes in one line, “suggested” on the lead's pick (never preselected), the number to press. “Something else…” is last and is a field.
5. **Footer**: ✎ Note (opens a one-line note for the lead above the footer and focuses it), Next time, let the lead decide these (a checkbox), then Let the lead decide (ghost) and Send ↵ (primary; reads “Pick one” until there's a choice).

Answered, it eases down to one line: “✓ You chose **Keep it behind a shim** · “Add a deprecation header too” · Sent to Checkout revamp” (or “Left to the lead: …”; with the rule, “It decides these next time”).

**Provide:** `decision` (`{ id, leadId, leadTitle, project, from: { title, agent }, question, age, blocks, brief, options: [{ label, detail, suggested }] }`), `answer`, `variant`; `answered({ choice, note, delegated, remember })`, `openEvidence(evidence)`, `openLead(id)`.

- Do keep options to five or fewer, each with its consequence; the brief explains the situation, not the options again.
- Do write the question so it can be answered without the brief; the brief is for when you're unsure.
- Don't keep optional fields open: the note and the excerpt wait to be asked for, so the card reads as a question, not a form.
- Don't use it for permissions (run this command?): those stay `ApprovalCard`s, answered by the lead within its autonomy or brought to you in their session.

**Keys** (card focused, not typing): 1–9 pick, ↵ send, L let the lead decide.

**Withdrawn**: when its task changes hands (you took it over) or its question goes stale, the card in the lead's chat becomes one quiet line (“Withdrawn: you took *Remove legacy coupon flow* over, so its agent asks you directly.”) and its Needs you row leaves.

**Motion:** height eases with `AutoHeight` as it collapses; the one-line result rises 4px and fades in; the note folds open.
