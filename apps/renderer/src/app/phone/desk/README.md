# Phone Desk

Desk follows work across projects. Start a task or team from New work. This folder owns the cross-project list and the detail at `/desk/:task/:session`, including `?question=<id>`. The phone shell owns Back, tab history, scroll and selection restoration, safe insets and the visual viewport. See [Phone](../../../../../../docs/phone.md) and [the host contract](../../../../../../docs/phone-host.md).

## Using Desk

- Open a waiting choice, compare the options by measure or read their trade-offs and affected briefs. Pick an option with an optional condition, write your own answer, ask for clarification or defer it. Leaving the choice to the lead requires a delegable question and a separate send. A successful answer returns to the previous place. Undo checks the exact decision again. Manage also offers Undo while the current plan permits it.
- Provider requests open the originating task and conversation. Desk never submits a permission response. A child conversation opened here uses the Desk history, preserving the independent Threads destination.
- **Progress** shows the brief, current work, checks, observations, open points and recovery instructions. A check image opens on its verifier task and saved revision. A result opens on the lead task and saved revision. Changes opens the current task comparison. A Git candidate identifies the checked commit and cannot stand in for the review service’s revision token.
- **Team** groups workers by status or the lead’s groups. Tap a row to enter its conversation, or expand the details for paths, dependencies, task tools and the builder handoff. Taking over stops dispatch and invalidates earlier verification. Handing back can resume work and uses the available assignment budget. Activity links use the assignment’s task and session together.
- **Replies** keeps the oldest unread exchange accessible alongside the bounded recent window. Opening it does not mark it read. Mark read and Follow up address a single delivery. For a held queue, review all the messages before resuming the conversation. Desk rereads the queue and blocks changed, partial or permission-blocked lists. The session operation resumes the whole queue and has no atomic queue revision, so a change after the final read can still race it.
- **Manage** offers pause, resume, budgets, local integration and worker presets. The machine’s lead page selects the limit rules. Current engines accept blank budgets. Older engines require 1–12 simultaneous agents and 1–200 assignments, with defaults of 3 and 24. A failed preset read preserves saved role choices.

## Ownership and delivery

[DeskComponent](desk.component.ts) consumes the existing [LeadStore](../../leads/lead.store.ts) and [ThreadDirectory](../threads/thread-directory.ts). Expand waiting items and replies independently. The list paginates through the store and never opens all the leads to calculate counts. Angular loads the [lead detail](desk-lead.component.ts) separately on entry.

[DeskPlan](desk-plan.ts) belongs to one detail route. It reuses coalesced plan reads and the workspace change stream. Scope, navigation, task, session, project and revision guard late replies. Selection only follows an already loaded matching row. The page releases subscriptions and timers on departure. The shared store owns any outstanding plan read. Private chat and evidence reads use cancellation on teardown.

[DeskSession](desk-session.ts) is keyed by the machine’s workspace provider. It retains up to 64 recently used lead views and 96 text drafts in memory across tab changes and lease renewal. A browser reload starts fresh. Connect also keeps [written replies](../../../../../../docs/phone.md#resume-writing-in-connect) by project, task, session, branch, lead start and field. A follow-up or question includes its original ID. Option notes, selected choices, proof suggestions and handoffs stay in memory. A confirmed send clears only its original unchanged text.

One operation per lead can be pending. Desk rereads the relevant plan before a change and sends a fresh request ID through the scoped client. A late receipt cannot move the user out of a different conversation. Lost, malformed or unconfirmed deliveries keep the draft and block further changes until the person checks the durable state and acknowledges the warning. Nothing is replayed on reconnect.

[Decision checks](desk-model.ts) require current proof from the matching verifier with one ordered passing observation per criterion. Only the person can accept it. Acceptance stays local and leaves tasks open. Finishing locally passes an explicit null remote and the exact ordered child IDs. Publishing needs a separate review of the machine’s destination, an unchecked consent control and confirmation. A changed candidate, team, proof or destination invalidates confirmation. An interrupted close can continue locally. Reopening retains earlier remote effects. The engine performs the final checkout, authority and lifecycle checks.

## Reproducing the disposable trial

Use the repository’s locked dependencies and run `pnpm phone:test` from the root. For a focused pass, run `pnpm exec ng test --watch=false --include 'src/app/phone/desk/**/*.spec.ts'` in `apps/renderer`. The tests mount the phone and exercise the portable client against [disposable responses](../../../../preview/phone/desk/desk-fixture.ts).

From the repository root, prepare shared contracts and tokens and run a private preview in PowerShell.

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
pnpm --dir packages/shared build
New-Item -ItemType Directory -Force apps/renderer/src/design-system | Out-Null
Copy-Item -LiteralPath docs/design-system/project/tokens.css -Destination apps/renderer/src/design-system/tokens.css
Set-Location apps/renderer
pnpm exec ng serve --build-target renderer:build:component-preview --host 127.0.0.1 --port 4414
```

In a second PowerShell at the root, run the [native capture](../../../../../../scripts/desktop-capture/README.md) with exclusive access to the shared motion recorder.

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$mutex = [System.Threading.Mutex]::new($false, 'Local\ElevenexPhone24Capture')
$taken = $false
try {
  try { $taken = $mutex.WaitOne([TimeSpan]::FromMinutes(10)) }
  catch [System.Threading.AbandonedMutexException] { $taken = $true }
  if (-not $taken) { throw 'Capture is in use' }
  pnpm desktop:capture scripts/desktop-capture/scenarios/phone-desk.mjs --url http://127.0.0.1:4414 --width 390 --height 844 --timeout 240 --out artifacts/phone-desk
  if ($LASTEXITCODE) { throw 'Capture failed' }
} finally {
  if ($taken) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
```

The [scenario](../../../../../../scripts/desktop-capture/scenarios/phone-desk.mjs) opens the gallery’s phone preview and checks its machine identity before installing the trial. It exercises real components with synthetic plans and receipts. It never submits a close, publish or permission request. Inspect the new PNGs and require `verified` to be true in `artifacts/phone-desk/report.json`. Stop the private preview when finished. Physical keyboards, OS insets, service credentials and the actual host require separate device and host trials.
