# Work on the phone

Work owns the Projects tab and New work in the [phone shell](../../../../../../docs/phone.md). Its only entry is `WorkComponent` with the shell’s current `WorkRoute`. Each visit uses one `PhonePageComponent`. Project creation, branch choice and confirmations are views or disclosures inside that page. Back and the four tabs still belong to `PhoneNavigation`.

## Starting and resuming

- Desk → New work opens the brief first. The text area has `data-focus="brief"` and the primary footer action has `data-focus="start"`. With one configured project and repository, writing a brief is sufficient. The project and mode selects keep their `project` and `mode` focus keys.
- On an empty machine, Projects → Create project or New work opens the machine folder browser. On a configured machine, use New project. Browse into a folder or choose it with a separate button. A plain folder needs explicit Git initialization during creation. Adding to an existing project accepts existing Git repositories. Appearance uses the shared project mark, palette, icons, emoji and image reader. Agent instructions are a settings edit after creation.
- New work pins the project, repository and branch choices to the draft. Changing repositories clears branch-specific fields. The branch picker requests at most 50 local and remote choices. The host searches display names. An explicit choice is checked by its full ref again before creation. A held branch can be a base. It cannot be claimed as another task’s existing branch.
- **Review before sending** prepares the task, then waits for a separate Send brief or Start lead. **Plan for later** records the planned stage without starting an agent. The optional brief stays on this phone. Use Return to brief on the task or Unfinished briefs in Projects. Keep brief for later frees the start form for another task. Resuming a saved brief preserves any other writing in that form.
- Agent choices use a bounded chat read on disclosure. The machine returns providers and presets with a session. On a machine with no available session, use Prepare first and choose an agent. Work checks the chosen preset against the new conversation, including model, reasoning and speed. Team presets get the same check. `LeadStore.limitRules` supplies the advertised limits. Newer hosts allow blank limits, up to 64 parallel agents and 10,000 assignments. Older hosts require both, defaulting to 3 and 24, up to 12 and 200.
- A single agent opens `/threads/{task}/{session}`. A lead opens the existing Desk conversation route `/desk/threads/{task}/{session}`, preserving the selected Threads conversation. Desk owns subsequent lead decisions. Chat owns active agent controls. Code owns staging, commits and sync.

## Ownership and recovery

`WorkPlaces` lives under the machine provider. It holds in-memory forms, request identities and cursor positions across tab changes and renewed document leases. It drops ordinary old visits before unsent edits or pending requests. Up to 12 briefs can be put aside at once. A reload or disconnect ends this in-memory state. No prompt, path, branch name or permission is added to navigation storage by Work.

In Connect, [BriefWriting](brief-writing.ts) restores text, title, mode, project, repository and branch choices from the [private device snapshot](../../../../../../docs/phone.md#resume-writing-in-connect). It keeps known task and session IDs separate from fresh briefs on the same route. After a reload, check Projects and chat before continuing. Choose agent and team settings again. Review before sending starts enabled, combining work starts off and a model switch pauses for a new send gesture. Request IDs and pending actions live only in the original document.

`ProjectWindow` uses the live project list and separate bounded pages when needed. Project filtering applies to the visible page. Task search is scoped to the selected project and active or closed state. `TaskWork` owns its anchored `WorkspaceOutline`, including earlier, nested and archived sessions. Reading these windows leaves the shared selection intact. `WorkFocus` handles focus after an in-page change and leaves route restoration to `PhonePageComponent`.

`StartFlow` records task creation, agent selection and message or lead delivery separately. An interrupted create uses the original repository and request ID to look up the task. Setup can continue on the machine while the user is away. Recovery checks the task and its first conversation before offering a fresh send gesture. It checks message delivery by ID and a lead by task, session and brief. A pending or unknown delivery stays locked. A confirmed rejection makes the brief editable. No reconnect, timer or read replays a write.

A new branch uses the engine’s isolated task setup. Existing branches, resumed starts and leads must pass a clean-workspace check before delivery. A lead requires a new branch. Setup recovery uses the choices advertised by the saved task and compares the offer again before applying it. Using a shared checkout, taking a committed snapshot, using a saved revision, restoring a branch and exceeding the workspace limit each require a deliberate choice. A saved revision uses the full commit identity.

Work checks task ownership with a task-pinned Desk read before mutations. The lead and its worker tasks remain managed on Desk. Project archive and deletion check project-pinned team work. Deletion also requires the exact project name. Session archive confirms the active nested agent IDs. Only an unused leaf without a local draft can be deleted. Closing a task previews conversations, running work, apps, terminals, unpushed commits and local changes. When available the commit preview supplies the staged count and revision. Changed effects require another review. Local changes require explicit acknowledgement that the workspace stays on the machine. Reopening does not restart stopped processes.

The portable API can rename a task and name a new session. It has no operation to rename an existing session, move a task to another project, detach a linked repository or enumerate archived projects. Session moves regroup a leaf inside its task. Recently archived keeps the project IDs archived in this phone workspace for restoration. Project and session creation have no request lookup by ID. An uncertain project is checked by name and the exact selected folders, one bounded page at a time. An uncertain session requires checking the saved task and conversations before creating another one.

## Disposable trial

Run the Angular tests from `apps/renderer` with the workspace toolchain.

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
pnpm exec ng test --watch=false --include "src/app/phone/work/**/*.spec.ts"
```

The tests use `preview/phone/work/work-fixture.ts` around the integrated phone gallery. Requests cross the phone HTTP and event decoders. The [capture scenario](../../../../../../scripts/desktop-capture/scenarios/phone-work.mjs) adds disposable machine operations from `preview/phone/work/capture-machine.mjs` to the preview document. It checks the preview machine identity and runs only against the component gallery. No preview module is imported by the production app.

Prepare shared and tokens as described in the [renderer guide](../../../../README.md). Serve the component preview from `apps/renderer` on an unused loopback port.

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
pnpm exec ng serve --build-target renderer:build:component-preview --host 127.0.0.1 --port 4415
```

From the repository root, serialize native captures with other phone trials on Windows. Choose a fresh output directory for each run.

```powershell
$mutex = [System.Threading.Mutex]::new($false, 'Local\ElevenexPhone24Capture')
$owned = $false
try {
  try { $owned = $mutex.WaitOne() }
  catch [System.Threading.AbandonedMutexException] { $owned = $true }
  if (-not $owned) { throw 'Capture lock not acquired.' }
  $out = 'artifacts/phone-work/' + [guid]::NewGuid().ToString()
  pnpm desktop:capture scripts/desktop-capture/scenarios/phone-work.mjs --url http://127.0.0.1:4415 --width 390 --height 844 --timeout 240 --out $out
  if ($LASTEXITCODE -ne 0 -or -not (Get-Content -Raw "$out/report.json" | ConvertFrom-Json).verified) {
    throw 'Capture did not verify.'
  }
} finally {
  if ($owned) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
```

Inspect the new PNGs and stop the preview server. The scenario covers touch project creation, native fields, branch errors, team options, a tab change during motion, light and dark themes, compact and landscape screens, larger text, keyboard space, reduced motion, task edits, nested sessions, close effects and an interrupted start recovered to its original conversation.
