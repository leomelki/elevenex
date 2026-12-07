# LeadHeader

Above a lead's chat, in `TaskHeader`'s place and shape (one row, 47px, a hairline under it). Implementation: `apps/renderer/src/app/leads/lead-header.component.*`; plan §4.3.

`LeadMark` (`md`), the goal as the title (full text in its tooltip), the **checkout chip** in mono (“web · main @ 3f2a1c9 · read only”; focusable, its tooltip and accessible name say how fresh the snapshot is, how far behind, and that the lead never changes it), then on the right `LeadProgress` inside a button that shows and hides the **Tasks** side view (`aria-expanded`, accessible name “Show tasks: 4 tasks, 1 done, …”), a divider, ⋯ and the panel toggle.

**Shrink order** (container query on the header): under 720px the progress label goes; under 560px the chip collapses to its icon; the title shrinks last.

**⋯ menu** (CDK menu, typed intents): Rename · Autonomy ▸ (radio items with each level's meaning) · Task limit (current value) · Rules (N)… · Spend (supplied words, or “—”) · Pause or Resume · Close lead… (danger).

**Provide:** `lead: LeadHeaderView` (`title`, `project`, `thinking`, `checkout { repo, ref, commit, freshness, behindBy? }`, `entries`, `autonomy`, `paused`, `taskLimit`, `rulesCount`, `spend?`), `panelOpen`.
**Handle:** `panelToggle()`, `action(LeadHeaderAction)`: `rename`, `autonomy { autonomy }`, `taskLimit`, `rules`, `budget`, `pause`, `resume`, `close`.

- Do reflect the lead's stored autonomy; never a window-global value.
- Don't truncate the title before the label and chip have gone.
