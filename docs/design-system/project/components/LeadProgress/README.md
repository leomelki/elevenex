# LeadProgress

A lead's progress at a glance, in `LeadHeader`. Implementation: `apps/renderer/src/app/leads/lead-progress.component.ts`; plan §4.3.

One 14×6 pill per entry, **in plan order**, toned by the entry's dominant signal: `running` (running, quiet or asked its lead), `attention` (needs you), `danger` (failed), `review` (ready for review: a PR is open), muted ink (done: merged, closed or cancelled), `line-strong` (reported, idle) and a dashed outline (planned or queued). With `label`, “1 of 4 done · 2 ready” follows; a zero ready part is omitted. Ready for review is never counted as done.

**Provide:** `entries: LeadEntryView[]`, `leadTitle`, `label` (default true). Released entries (taken over) leave the bar. The public `summary` signal lists every state (“4 tasks, 1 done, 1 ready for review, 1 working, 1 planned”) for the owning button's tooltip and accessible name; the component also renders it visually hidden.

- Owners hide the label in a shrink step with `--lead-progress-label-display: none`.
- Don't make it a percentage: four tasks are four things.
- Don't repeat it in the Tasks side view.

**Motion:** each pill eases to its new color over `dur-slow`. Reduced motion: colors apply at once.
