# WorkStart

The one place new work starts, in the main area: the sidebar's **New**, ⌘N (Task) and ⌘L (Lead) all open it. You type first and choose who drives it with one switch, which keeps the draft. Implementation: `apps/renderer/src/app/leads/work-start.component.*`; plan §4.10. Horizontally centered, no wider than `chat-max`, anchored near the top so the hint and examples fold below the composer without moving it:

1. A small `Segmented` switch, **Task · Lead** (a controlled `mode` model). The owner opens it on the last mode used, or the shortcut's.
2. The mode's mark: a neutral task tile, or `LeadMark` (`lg`) on the project's color. They crossfade.
3. The heading (`display`), “What should we work on?” or “What's the goal?”, then one line on what the mode means. Both lines share one grid cell, so switching never moves the composer; the hidden one is `aria-hidden`.
4. The composer, **projected**: the ordinary `Composer` (same field, toolbar and square Send as a conversation). It stays mounted across modes, so the owner's draft survives every switch. Send keeps its icon; the owner passes `[submitLabel]="workStartLabel(mode)"` with `[submitLabelVisible]="false"`, so its accessible name and tooltip read **Start task** or **Start lead** · ↵.
5. **Where it runs** sits in that composer's toolbar (`composerSettings`), never as a separate chip row: the project (a menu in All projects), the repository (a menu with several, a static label with one), then in **Task** mode the branch trigger “*feat/…* from main ⌄” and the agent, and in **Lead** mode the session agent picker labelled **Default worker** and **Autonomy: Auto ⌄** with each level's meaning. The branch trigger opens `WorkStartBranchMenu`, an anchored dialog with branch search over `BranchPicker` rows: New branch first, held branches disabled, loading and Retry states. It closes on a pick, Escape or an outside click and returns focus to its trigger. Nothing opens inline below the composer.
6. A start error folds in under the composer as an alert, “Couldn't start lead: *reason*”, with Retry; the draft stays. When Start cannot run yet (no project or repository), a quiet status line says why.
7. **Task mode only**, when the owner judges the draft to hold several pieces of work: “This reads like several tasks · Give it to a lead ⌘L”. It switches only when pressed.
8. **Lead mode only**: up to three example goals as pills.

**Provide:** `mode` (model), `project` (for the mark's hue), `suggestLead`, `examples`, `busy`, `error`, `notice`; the composer, with its toolbar controls, as content.
**Handle:** `modeChange`, `example(text)`, `retry()`.

- Do let Start start at once: a task appears as an optimistic row with its session open; a lead appears with “Planning the work” and its chat opens.
- Don't add steps before typing; every choice has a default in the composer toolbar.
- Don't guess the mode for the person.

**Motion:** rises 6px and fades in on `dur-slow`. Switching crossfades the mark, heading and line; the hint, error and examples fold. Reduced motion: states apply at once. Hidden folds are inert, so their controls leave the tab order.
