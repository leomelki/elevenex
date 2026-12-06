# LeadProgress (draft)

A lead's progress at a glance, in `LeadHeader`: one 14×6 pill per task, in plan order, colored by what its agent does: `running`, `attention` (needs you), `danger` (failed), muted ink (done), a dashed outline (planned). With `label`, “2 of 4 done” follows, the count rolling. It sits inside the header's button that shows and hides the lead's **Tasks** side view.

**Provide:** `tasks`, `label` (default true). Tasks you took over (`released`) are yours, so they leave the bar. It carries its own text summary for screen readers (“1 of 4 tasks done, 1 waiting on you, 1 running, 1 planned”).

- Don't make it a percentage: four tasks are four things, not 25% steps.
- Don't repeat it in the Tasks side view: the header already shows it while the side view is open.

**Motion:** each pill eases to its new color over `dur-slow`.
