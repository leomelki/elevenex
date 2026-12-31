# Phone viewers

Tools opens Browser, Apps and Artefacts for one task. Each destination is a full phone page. The shell owns global tabs, Back, focus restoration, safe insets and the keyboard viewport. The viewer components load on demand. They take the existing `ViewerRoute` from the shell and use `PhoneEngine` for every read, action and WSS connection.

## Ownership and interruptions

- `ViewerSession` pins the workspace lease, task and route. The host can keep the outgoing page visible for motion. Only the current page can use its results or send input.
- `ViewerSocket` drops a slow or malformed channel, closes on backgrounding and owns the abort signal passed to the engine. There is no send queue across connections. A disconnect during an action can leave the outcome unknown. Check the current page or app list before acting again.
- `ViewerMemory` keeps up to 48 local places per workspace in memory. It holds unsent addresses and text, reading positions and view choices. No frames, output text, credentials, controller tokens or executable content go into navigation history.
- `screen/` maps a tap, drag, scroll or key to the scene that was actually painted. A swipe scrolls. Drag sends a held pointer. In a magnified app view, swipe pans locally and the arrow buttons scroll the app. Keyboard opens a native text area. Type or Ctrl+Enter sends the draft. The key strip includes Tab and Escape so hardware Tab and Escape remain available for the shell.

## Browser

The list and restored links read the passive initial state. Opening a live viewer can replace another viewer of this task. A tap carries a single opening intent across the route change. When switching or creating tabs, `BrowserVisits` transfers the existing live connection to the exact new route and requests fresh state. Only the same workspace, lease and task can accept that transfer. An interrupted transfer expires and closes the socket. Restoring a URL, regaining the network or leaving another viewer in control never claims the WSS channel automatically.

The task browser runs on the computer. Its address field accepts HTTP and HTTPS and offers the task's local servers on blank tabs. A tab owned by an agent stays passive. Even selecting or resizing it could change its driver on the host. **Take control** and **Allow agent access** require confirmation. Pending agent requests have their own completion or cancellation actions. File transfer, authenticators and sharing a picked element require desktop support.

`browser-link.ts` correlates increasing request IDs, bounds pending calls and cancels outstanding JPEG waits. Panel layouts deliberately omit a detached tab ID. `browser-display.ts` checks logical dimensions and display epochs, acknowledges H.264 frames after painting, and falls back to one JPEG at a time. Input goes through the shared browser input lane with the painted generation. A text draft clears only on a matching receipt if it has remained unchanged. Replacing the page or changing control retires old decoders, frames and gestures.

## Apps

The list comes from the task. Review the program, arguments and folder before confirming a launch. Launch again follows the new run returned by the host. Stop, decline and opening setup on the computer are separate confirmed actions. Setup and permission notices describe what the computer needs. The phone never grants OS permissions.

App pictures require WebCodecs with H.264 support. A viewer starts in **Watching**. **Control app** enables input until release, refusal, a new scene, loss of focus or disconnection. The host decides whether to accept it. App input can be refused, and has no positive delivery receipt. A text draft clears when the channel accepts every piece. `taskAppShown` validates the wire header. The shared bounded decoder paints each admitted picture before sending `seen`. Output and actions remain available when video cannot be decoded.

Output uses the host's UTF-8 byte cursor. Only the selected, visible run follows new text. Scrolling up, selecting text or pressing Pause latches the reader. A return reloads the same byte range and offset if still available. Latest resumes following. The reader keeps at most 256 KiB and marks gaps.

## Artefacts

The catalog and Versions use bounded host pages, grouped by saved folder in the catalog. A proof or chat link may pin an ID, revision, bundled page and part. Missing versions or pages are reported without substituting the latest. Copy link includes the exact revision and current selection. Clipboard failure exposes selectable text.

Markdown uses the shared inert renderer. Chart steps, series and All values expose the underlying data. Only confined PNG, JPEG, GIF and WebP data can reach an image element. The phone checks the compressed size and advertised dimensions before decoding, with a ceiling of 4096 per side and eight million pixels.

HTML is available as extracted text and exact source. The reader scans strings for structural text and literal IDs. It never inserts markup into the DOM, creates a document frame, executes scripts, follows links or loads referenced resources. Contents exposes the admitted saved pages and raster assets separately. Complex markup may need source inspection. Interactive HTML requires the desktop's isolated artefact viewer.

## Disposable capture

Run `pnpm phone:test` from the repository root to compile shared contracts, sync the design tokens and run the Angular phone tests. For a focused repeat, use `pnpm --dir apps/renderer exec ng test --watch=false --include 'src/app/phone/viewers/**/*.spec.ts'`.

In PowerShell, start the component preview on its own loopback port.

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
pnpm --dir apps/renderer exec ng serve --build-target renderer:build:component-preview --host 127.0.0.1 --port 4419
```

From another PowerShell in the repository root, run one native motion capture at a time.

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
$env:ELECTRON_RUN_AS_NODE = $null
$mutex = [System.Threading.Mutex]::new($false, 'Local\ElevenexPhone24Capture')
$owned = $false
try {
  try { $owned = $mutex.WaitOne() }
  catch [System.Threading.AbandonedMutexException] { $owned = $true }
  pnpm desktop:capture scripts/desktop-capture/scenarios/phone-viewers.mjs --url http://127.0.0.1:4419 --width 390 --height 844 --out artifacts/phone-viewers/capture --timeout 180
} finally {
  if ($owned) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
```

Inspect the PNGs and require `verified: true` in the output directory's `report.json`. Stop the preview when finished. The scenario installs disposable replies in the isolated preview, generates local sample frames with the browser host's existing encoder, exercises the actual Angular viewers and replays traffic through the compiled desktop gateway validators. It uses no paired host or external service. Device keyboards, OS capture permissions and live network behavior require separate host and device trials.
