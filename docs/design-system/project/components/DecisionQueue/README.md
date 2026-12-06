# DecisionQueue (draft)

**Needs you**, in the main area: the decisions waiting on you, one at a time, across every lead and project. Its header is `TaskHeader`-shaped: ◆, “Needs you”, “1 of 3 decisions”, then previous and next (K, J). Below, the decision alone (`DecisionCard` `focus`, no wider than 680px) and two quiet links: Open *the lead* and Open *the agent's session*.

- Opens from a decision row in the sidebar's Needs you, from a lead's Tasks side view (Decide →), or with ⌘I (the oldest first).
- Answering moves on by itself once the card has settled into its answer (about a second); the sidebar row folds out and the counts roll.
- With no decision left: a done glyph, “No decisions waiting”, what is still running (“4 leads and 6 agents are working”), and, if sessions you drive have questions, one button to the first of them (“2 questions in your own tasks →”). Those open in their session, never here.
- Don't sort by guessed urgency: oldest first, so nothing starves. A decision that blocks agents says so on the card.

**The sidebar's Needs you area** is one list for both kinds: a lead's decisions (the question, then *lead · task*) and the questions of sessions you drive (the session, then *project · task*), as `SessionRow` two-line rows, oldest first. Three show; “Show N more” reveals the rest. The owner renders it and tells `TaskList` not to render its own (`attentionShortcuts: false`).
