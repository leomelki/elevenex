# WorkStart

The one place new work starts, in the main area: the sidebar's **New**, ⌘N (Task) and ⌘L (Lead) all open it. You type first and choose who drives it with one switch, which keeps the draft. Implementation: `apps/renderer/src/app/leads/work-start.component.*`; plan §4.10. Horizontally centered, no wider than `chat-max`, anchored near the top so the hint and examples fold below the composer without moving it:

1. A small `Segmented` switch, **Task · Lead** (a controlled `mode` model). The owner opens it on the last mode used, or the shortcut's.
2. The mode's mark: a neutral task tile, or `LeadMark` (`lg`) on the project's color. They crossfade.
3. The heading (`display`), “What should we work on?” or “What's the goal?”, then one line on what the mode means. Both lines share one grid cell, so switching never moves the composer; the hidden one is `aria-hidden`.
4. **Where it runs**, a group of chips: the project (a ⌄ button when `projectPickable`, in All projects), the repository (when supplied; a button when `repoPickable`), then in **Task** mode the branch chip “*feat/…* from main ⌄” (opens `BranchPicker`, or `NewTask` for an existing branch) and in **Lead** mode “main · read only”, “Tasks on *preset* ⌄” and the labelled **Autonomy: Auto ⌄** dropdown with each level's meaning.
5. The composer, **projected**. It stays mounted across modes, so the owner's draft survives every switch. The owner passes `[submitLabel]="workStartLabel(mode)"` so the primary button reads **Start task** or **Start lead** with ↵.
6. A start error folds in under the composer as an alert, “Couldn't start lead: *reason*”, with Retry; the draft stays.
7. **Task mode only**, when the owner judges the draft to hold several pieces of work: “This reads like several tasks · Give it to a lead ⌘L”. It switches only when pressed.
8. **Lead mode only**: up to three example goals as pills.

**Provide:** `mode` and `autonomy` (models), `project`, `projectPickable`, `repo`, `repoPickable`, `branch`, `existingBranch` (the chip reads “*branch* · existing”), `base`, `crew` (`LeadAgentMark`), `suggestLead`, `examples`, `busy`, `error`; the composer as content.
**Handle:** `modeChange`, `autonomyChange`, `projectRequested(origin)`, `repoRequested(origin)`, `branchRequested(origin)`, `crewRequested(origin)`, `example(text)`, `retry()`.

- Do let Start start at once: a task appears as an optimistic row with its session open; a lead appears with “Planning the work” and its chat opens.
- Don't add steps before typing; every choice has a default on the one line.
- Don't guess the mode for the person.

**Motion:** rises 6px and fades in on `dur-slow`. Switching crossfades the mark, heading and line; the hint, error and examples fold. Reduced motion: states apply at once. Hidden folds are inert, so their controls leave the tab order.
