# Desk and leads, reworked

A working mockup of the next lead pages. It runs in the production workspace: the
shell, sidebar, composer, Changes, dialogs and `LeadStore` are the real ones. Open
`/lead-next` in `pnpm desktop:preview`. **Today** shows the current pages on the same
data. Nothing here is imported by the product.

## What moves where

| Here | Becomes |
| --- | --- |
| `goal-ring`, `check-mark`, `proof-chip`, `lead-check`, `doing-line`, `live-clock` | New files in `src/app/leads` |
| `lead-result`, `lead-progress`, `lead-reply` | Replace the files of the same name |
| `lead-place`, `lead-outline`, `desk` | Their templates and styles replace today's. The classes shrink to what they add |
| `desk-reply` | New in `src/app/leads` |
| `lead-next.models.ts` | Optional fields in `packages/shared/src/leads.ts` |
| `NextLeadStore`, `LeadViews` | Part of `LeadStore`, read from those fields |
| `next-workspace.component.ts` | Deleted. It only lists which component replaces which |

`lead-bar` goes away. `+ Task` and its form go with it.

`progress` becomes an entry of `PANEL_TOOLS`, of the `selectPanel` list and of the saved
view. `AppShell.splitMain` and `splitChange` have no other user and can be removed.

## Rules the pages rely on

- **Outcomes are counted, tasks are not.** A goal is as far as its proven outcomes. A task
  that failed and was done again counts once, and the story still tells it.
- **The page has the outcome, the side panel has the work.** Neither repeats the other.
- **Evidence has a type**: pictures, a difference or a number. One sentence is there on
  request.
- **Whatever is left open has a button.** Without an action it is not shown.
- **Things that run show time and what happens**, in the ring, the sidebar and the Desk.
- **What somebody asked stays theirs** until they have read the answer. It waits on the Desk
  when they left.

Texts have limits that the engine enforces: outcome 40 characters, headline 60, open point
50, moment 32, how it was checked 120. Plans without the new fields fall back to the first
sentence of what was observed, behind the same row.

The scripted agents, texts and timing are in `lead-next-fixture.ts`.
