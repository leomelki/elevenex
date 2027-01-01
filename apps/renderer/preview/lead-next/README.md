# Desk and goal walkthrough

Run `pnpm desktop:preview` and open [the goal walkthrough](http://127.0.0.1:4310/lead-next).
The page mounts the production machine workspace. Use **Play the whole goal**,
select a phase or ask the lead a question. The scripted replies, example
screenshots and state changes live here. The page never runs an agent or
pushes to a remote.

The [workspace guide](../../src/app/workspace/README.md#desk-leads-and-linked-tasks)
describes the product controls. Keep the fixture on the shared lead types
when changing the contract. The two regression scenarios exercise the real
components with scoped preview adapters.

```sh
pnpm desktop:capture scripts/desktop-capture/scenarios/lead-outcomes.mjs --url http://127.0.0.1:4310/lead-next
pnpm desktop:capture scripts/desktop-capture/scenarios/desk-leads.mjs --url http://127.0.0.1:4310/connected-workspace
```
