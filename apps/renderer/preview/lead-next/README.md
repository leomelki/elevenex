# Desk and goal walkthrough

Run `pnpm desktop:preview` and open [the goal walkthrough](http://127.0.0.1:4310/lead-next).
The page mounts the production machine workspace. Use **Play the whole goal**,
select a moment or ask the lead a question. The scripted replies, example
screenshots and state changes live here. The page never runs an agent or
pushes to a remote.

| Moment | What it is for |
| --- | --- |
| New goal | No plan yet, so the page is a plain chat |
| Building, Checking, A check failed | A goal over two repositories, with a different agent on each task |
| Ready, Accepted | The result over the composer, and one dialog that pushes both repositories |
| Question | A goal of an older engine, which knows neither repositories nor models |
| Ten returns | A long talk in which ten agents come back: together, one after the other, during a turn, with a cut report, two that failed and one that is blocked. `fixture.comeBack(1)` to `(3)` let two more come back |
| 64 tasks | Three repositories, long names, and in the sidebar two checkouts that need a person |
| No goals | The start, and the empty Desk behind it (Escape) |

`fixture.leads.pushesBefore = 1` lets the next push stop after one repository.

The [workspace guide](../../src/app/workspace/README.md#desk-leads-and-linked-tasks)
describes the product controls. Keep the fixture on the shared lead types
when changing the contract. The regression scenarios exercise the real
components with scoped preview adapters.

```sh
pnpm desktop:capture scripts/desktop-capture/scenarios/lead-outcomes.mjs --url http://127.0.0.1:4310/lead-next
pnpm desktop:capture scripts/desktop-capture/scenarios/lead-returns.mjs --url http://127.0.0.1:4310/lead-next
pnpm desktop:capture scripts/desktop-capture/scenarios/desk-leads.mjs --url http://127.0.0.1:4310/connected-workspace
```
