# LeadHeader

Above a lead's chat, in `TaskHeader`'s place and shape (one row, 47px, a hairline under it). Implementation: `apps/renderer/src/app/leads/lead-header.component.*`; plan §4.3.

The header shows `LeadMark` (`md`), the goal with its full text in a tooltip, and a monospaced chip naming the repository for the lead’s tasks. Older leads with a snapshot also show its revision. On the right is `LeadProgress` inside a button that shows and hides the **Tasks** side view (`aria-expanded`, accessible name “Show tasks: 4 tasks, 1 done, …”), a divider, ⋯ and the panel toggle.

**Shrink order** (container query on the header): under 720px the progress label goes; under 560px the chip collapses to its icon; the title shrinks last.

**⋯ menu** (CDK menu, typed intents): Rename · Autonomy ▸ (radio items with each level's meaning) · Task limit (current value) · Rules (N)… · Spend (supplied words, or “—”) · Pause or Resume · Close lead… (danger).

**Provide:** `lead: LeadHeaderView` (`title`, `project`, `thinking`, `repository`, optional legacy `checkout` metadata, `entries`, `autonomy`, `paused`, `taskLimit`, `rulesCount`, `spend?`), `panelOpen`.
**Handle:** `panelToggle()`, `action(LeadHeaderAction)`: `rename`, `autonomy { autonomy }`, `taskLimit`, `rules`, `budget`, `pause`, `resume`, `close`.

- Do reflect the lead's stored autonomy; never a window-global value.
- Don't truncate the title before the label and chip have gone.
