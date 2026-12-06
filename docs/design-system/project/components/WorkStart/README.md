# WorkStart (draft)

The one place new work starts, in the main area: the sidebar's **New**, ⌘N (Task) and ⌘L (Lead) all open it. You type what you want first and choose who drives it with one switch, which keeps the draft. Horizontally centered, no wider than `chat-max`, and anchored near the top so the hint and examples fold below the composer without moving it:

1. A small `Segmented` switch, **Task · Lead**. It opens on the mode you used last (or the shortcut's mode).
2. The mode's mark: a neutral task tile, or `LeadMark` (`lg`) on the project's color. They crossfade.
3. The heading (`display`): “What should we work on?” or “What's the goal?”, then one line on what that mode means. Both descriptions share one grid cell and crossfade, so the taller one sets the height and switching never moves the composer.
4. Where it runs, as one line of quiet chips. **Task**: “Payments API · web · *feat/make-checkout-retries* from main ⌄” (the branch is named from the draft as you type; the chip opens `BranchPicker`). **Lead**: “Payments API · web · main · read only · Agents on Claude Code · Sonnet ⌄” (the starting preset for its tasks is a menu).
5. The composer (projected). In Task mode it is the task's first session: Plan/Code, agent and permissions as in `SessionStart`. In Lead mode its agent chip is the lead's own model and its permission picker sets autonomy.
6. **Task mode only**, when the draft reads like several pieces of work: one quiet line, “This reads like several tasks. Give it to a lead ⌘L”. It never switches by itself.
7. **Lead mode only**: up to three example goals as quiet pills that fill the composer.

**Provide:** `mode`, `project`, `hue`, `repo`, `base`, `branch`, `crew` (preset), `examples`, `suggestLead`; `modeChange(mode)`, `example(text)`, `branchRequested(origin)`, `crewRequested(origin)`; the composer as content.

- Do let Send start at once. A task is created with its branch and its first session running; a lead names itself from the goal, appears in the sidebar and starts planning.
- Do keep the classic `NewTask` card for an exact branch or an existing one: the branch chip opens it with the draft's title.
- Don't add steps before typing. Repository (with several), branch, preset and autonomy have defaults and live on the one line.
- Don't guess the mode for the person. The several-tasks hint is a suggestion, judged by the owner (several separate asks, or a long goal).

**Motion:** rises 6px and fades in on `dur-slow`. Switching modes crossfades the mark, heading and line (`EaseSwap`); the hint and examples fold. Reduced motion: states apply at once.
