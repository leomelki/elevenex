# Phone conversations

`ChatComponent` receives the shell's `ThreadRoute`. Both `/threads/:taskId/:sessionId`
and `/desk/threads/:taskId/:sessionId` use the same conversation. A child opened
from Desk stays in Desk. The separate Threads place and draft stay intact.

## Reading and writing

- The newest message follows the live stream. Scroll up to read. **Earlier
  messages** and **Newer messages** walk the bounded transcript. **Latest**
  returns to the live end. If paging has displaced that end, return there
  before sending. History searches loaded messages and focuses the selected
  turn. It is also available under **Add context** while the queue is active.
- **Agent settings** lists the providers and controls advertised by the
  machine. The agent becomes fixed when a conversation starts. Pick a model,
  effort and fast mode where supported. Tap the current mode for plan and
  permission controls. Permission changes require a second, explicit action.
  A turn already granted full access may keep it until that turn finishes.
- Presets save the agent, model, effort and fast setting. Edit or reorder a
  saved choice, make it the machine default or delete it. Undo is available
  while the returned revision still matches. Presets do not grant permissions.
- Return inserts a newline. **Send message** starts work. During a live turn,
  **Queue** waits its turn and **Steer** gives the agent text at the next
  opportunity. Steering requires support from the current provider and no
  pending context. Some commands always queue. **Stop turn** asks for
  confirmation and is also in the queue when typing. A held queue resumes
  only on request.
- Hardware keyboard shortcuts are scoped to the composer. Ctrl or Command
  plus Enter uses the current send or queue action. Alt plus Enter steers
  when available. Ctrl or Command with U opens context, J opens settings and
  period reviews a stop. Composition and repeated keydown cannot submit.
  Dictation uses the phone keyboard. Pasted text fits the selection or is
  refused intact. Clipboard files use the attachment uploader.
- [Add to chat](../context/README.md) from Files, Changes or Artefacts
  opens a preview in an existing conversation. **Edit reference** edits or
  removes staged text independently of your message. It stays in memory with
  the resident draft. **Send** or **Queue** appends it after your writing,
  within the combined 64,000 character limit. Steering is unavailable
  while a reference is staged.
- **Add context** offers the native file and photo pickers. Selections upload
  to the paired machine. Review and remove them there before sending. Type
  `@` for a conversation from the loaded workspace, or `/` at the start for
  the provider's command list. Choosing a command only inserts it. Task file
  search inserts a workspace-relative path. A conversation mention includes
  a snapshot when sent.
- **Message actions** opens editing, a new chat from the prompt, turn
  activity, recorded changes and agents. Editing checks the saved revision
  and shows the affected later messages before replacement. Starting a new
  conversation copies only the prompt text to an independent draft in the
  same task. The portable API has no transcript clone operation.
- Recorded changes are read by turn ID and revision. **Open file** goes to
  the current task file and the first changed line available on that page.
  **Review task changes** opens the workspace review. File links preserve
  line and column. App and terminal links preserve the run ID. Artefact
  links preserve their task, revision, page and part. External web links are
  copied for the browser. The phone never executes message HTML.

## Ownership and interruptions

The shell owns navigation, connection, safe insets, keyboard viewport,
`PhoneDevice` and `SessionChatDrafts`. This feature provides one
`SessionChatStore`, attachment uploader and media resolver per mounted chat.
`ChatSession` verifies the route, selected task, session, lease and window
visibility before actions. Read resources pair their abort signals with the
portable client's request groups. File-name search uses only the scoped
`PhoneEngine` code operations. No prompt, response or file bytes enter a URL.

The local panel union presents one screen at a time. The transcript stays
mounted and inert behind it. Closing restores focus or returns to the
composer selection. `ChatReadingDirective` preserves the first visible turn
when a page is prepended or images resolve, while `PhonePageComponent`
owns live following. Tool details and full text load on inspection. Images
and videos come from bounded, validated media receipts. Leaving the media
screen releases its native player.

The machine's local draft record keeps composer text and delivery IDs across
reloads. Attachments, mentions, custom answers, unsaved edits, preset forms
and creation receipts stay in memory with the resident draft. Recheck
context after a reload. The phone never replays a prompt, queue mutation,
approval or creation after an interruption.

- Queue editing uses **Remove and move to draft**. The API has no atomic
  queued-text replacement. A confirmed removal releases the edited text
  into an empty composer. A changed or uncertain message remains available
  to copy and review. Restore mentions and attachments before sending.
- **Check delivery** queries the original send ID. A declined local message
  can return to an empty composer. An unconfirmed engine message offers a
  separate explicit resend confirmation because repeating work is possible.
- A request is reviewed with its original target, provider, ID and contents.
  Replaced requests are inert. Remembered approvals have a second step.
  Unsupported requests can only be declined here. Copying an authentication
  link never answers the request.
- Stable shell controls include `[data-focus=composer]`, **Send message**,
  **Queue message**, **Review task changes** (`[data-focus=changes]`) and
  `ex-markdown`. Recorded change cards use `changes-<turnId>` so Back can
  restore focus to the correct card.

## Disposable trial

From the repository root, `pnpm phone:test` checks the phone contracts and
Angular tests. `pnpm phone:build` compiles the browser entry. For a focused
run use `pnpm --dir apps/renderer exec ng test --watch=false --include src/app/phone/chat/*.spec.ts`.
The integration tests mount the real phone with a disposable HTTP and event
stream fixture from `apps/renderer/preview/phone/chat/chat-fixture.ts`.

For the visual trial, start the component gallery on a dedicated loopback
port from PowerShell. Use another terminal for capture. The default gallery
on port 4310 also works with a matching `--url`.

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
pnpm --dir packages/shared build
New-Item -ItemType Directory -Force apps/renderer/src/design-system | Out-Null
Copy-Item -LiteralPath docs/design-system/project/tokens.css -Destination apps/renderer/src/design-system/tokens.css
pnpm --dir apps/renderer exec ng serve --build-target renderer:build:component-preview --host 127.0.0.1 --port 4416
```

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
$env:ELECTRON_RUN_AS_NODE = $null
$mutex = [Threading.Mutex]::new($false, 'Local\ElevenexPhone24Capture')
$owned = $false
try {
  try { $owned = $mutex.WaitOne() }
  catch [Threading.AbandonedMutexException] { $owned = $true }
  pnpm desktop:capture scripts/desktop-capture/scenarios/phone-chat.mjs --url http://127.0.0.1:4416 --width 390 --height 844 --out artifacts/phone-chat
} finally {
  if ($owned) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
```

Inspect the PNGs and require `verified: true` in the output directory's
`report.json`. The scenario mounts the gallery's phone preview, installs
`preview/phone/chat/capture.mjs` only in that document and confines commands,
media and clipboard feedback to its disposable fixture. It covers both
themes, reduced and interrupted motion, touch sizes, composition, short
keyboards, live and historical reading, queue actions, decisions and
attachment recovery. This checks Chromium and the Angular components.
Native pickers, microphone dictation and live provider sessions still
require separate device and host trials. Stop the gallery after capture.
