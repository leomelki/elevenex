# Phone viewers

Tools opens Browser, Apps and Artefacts for one task. Each destination is a full phone page. The shell owns global tabs, Back, focus restoration, safe insets and the keyboard viewport. The viewer components load on demand. They take the existing `ViewerRoute` from the shell and use `PhoneEngine` for task resources and viewer connections. Native Files operations use the scoped `PhoneConnection` and `PhoneGateway`.

## Ownership and interruptions

- `ViewerSession` pins the workspace lease, task and route. The host can keep the outgoing page visible for motion. Only the current page can use its results or send input.
- `ViewerSocket` drops a slow or malformed channel, closes on backgrounding and owns the abort signal passed to the engine. There is no send queue across connections. A disconnect during an action can leave the outcome unknown. Check the current page or app list before acting again.
- `ViewerMemory` keeps up to 48 local places per workspace in memory. It holds unsent addresses and text, reading positions and view choices. No frames, output text, credentials, controller tokens or executable content go into navigation history.
- `screen/` maps a tap, drag, scroll or key to the scene that was actually painted. A swipe scrolls. Drag sends a held pointer. In a magnified app view, swipe pans locally and the arrow buttons scroll the app. Keyboard opens a native text area. Type or Ctrl+Enter sends the draft. The key strip includes Tab and Escape so hardware Tab and Escape remain available for the shell.

## Browser

The list and restored links read the passive initial state. Opening a live viewer can replace another viewer of this task. A tap carries a single opening intent across the route change. When switching or creating tabs, `BrowserVisits` transfers the existing live connection to the exact new route and requests fresh state. Only the same workspace, lease and task can accept that transfer. An interrupted transfer expires and closes the socket. Restoring a URL, regaining the network or leaving another viewer in control never claims the WSS channel automatically.

The task browser runs on the computer. Its address field accepts HTTP and HTTPS and offers the task's local servers on blank tabs. A tab owned by an agent stays passive. Even selecting or resizing it could change its driver on the host. **Take control** and **Allow agent access** require confirmation. Pending agent requests have their own completion or cancellation actions. Use **Select part of page for chat** to [review a local crop](../context/README.md#share-part-of-the-task-browser) and choose a conversation in this task. Only **Add to draft** uploads the reviewed image. Supported hosts allow [user-selected uploads](browser/README.md). Connect also offers **Review download** on the active tab you control. Authenticators, live element pins and agent-requested element sharing still require desktop support.

## Save to Files in Connect

The [native Files protocol](../../../../../../docs/phone-connect.md#save-a-pinned-result-to-files) requires the Connect lease’s `phoneExports: 1`. The report reader sends only the verified task, artefact ID, positive revision and a new operation UUID. Text, Markdown and chart JSON retain their original UTF-8 bytes with a `.txt` extension. Reading HTML, bundles and images is unchanged.

The browser also requires live `phoneDownload: 1`. **Review download** fetches just the name, original site or unknown origin, and byte count. Only **Save to Files** chooses the reviewed copy. Rust reads the bytes on this same viewer. The proposed `.bin` is untrusted. Empty downloads cannot be saved. Use **Show other download** if a second copy is waiting. Returning to the download, cancelling or saving leaves the browser copy available. **Discard download…** asks before removing that copy for the whole task.

`SaveToFilesComponent` starts one operation from a visible, trusted gesture. Native review and the system picker can each hide the WebView, even before the first receipt arrives. While hidden, polling pauses and browser input stays disabled. On return, the renderer checks the same operation in the original scope. The scope and download viewer share one 180-second allowance across both screens. Native code handles background cancellation and the host enforces expiry. Leaving the route or losing the task or viewer still interrupts the save.

A pending or claimed operation still requires a provider receipt. Check status after interruption, then check Files if unconfirmed. Every new attempt requires a new gesture.

If the tab generation changes under Files, the old review ends. The same viewer continues to receive invalidations until return or the original deadline. A replacement panel waits for visibility before its first check. **Review download** becomes available only for the current, ready tab under your control. Reviewing again keeps the interruption warning until you explicitly start a new save. A replacement upload request always starts with an empty selection.

`browser-link.ts` correlates increasing request IDs, bounds pending calls and cancels outstanding JPEG waits. Panel layouts deliberately omit a detached tab ID. `browser-display.ts` checks logical dimensions and display epochs, acknowledges H.264 frames after painting, and falls back to one JPEG at a time. Input goes through the shared browser input lane with the painted generation. A text draft clears only on a matching receipt if it has remained unchanged. Replacing the page or changing control retires old decoders, frames and gestures.

## Apps

The list comes from the task. Review the program, arguments and folder before confirming a launch. Launch again follows the new run returned by the host. Stop, decline and opening setup on the computer are separate confirmed actions. Setup and permission notices describe what the computer needs. The phone never grants OS permissions.

App pictures require WebCodecs with H.264 support. A viewer starts in **Watching**. **Control app** enables input until release, refusal, a new scene, loss of focus or disconnection. The host decides whether to accept it. App input can be refused, and has no positive delivery receipt. A text draft clears when the channel accepts every piece. `taskAppShown` validates the wire header. The shared bounded decoder paints each admitted picture before sending `seen`. Output and actions remain available when video cannot be decoded.

Output uses the host's UTF-8 byte cursor. Only the selected, visible run follows new text. Scrolling up, selecting text or pressing Pause latches the reader. A return reloads the same byte range and offset if still available. Latest resumes following. The reader keeps at most 256 KiB and marks gaps.

## Artefacts

The catalog and Versions use bounded host pages, grouped by saved folder in the catalog. A proof or chat link may pin an ID, revision, bundled page and part. Missing versions or pages are reported without substituting the latest. Copy link includes the exact revision and current selection. Clipboard failure exposes selectable text.

**Add to chat** proposes a [reference in an existing conversation](../context/README.md) pinned to the displayed revision, page and selected part. Select text in the reader for **Ask about selection**. The optional quote previews up to 320 UTF-16 units with whitespace collapsed. A missing section must be cleared or changed first. The reader sends no report file or executable content to a viewer.

Markdown uses the shared inert renderer. Chart steps, series and All values expose the underlying data. Only confined PNG, JPEG, GIF and WebP data can reach an image element. The phone checks the compressed size and advertised dimensions before decoding, with a ceiling of 4096 per side and eight million pixels.

### Reading a saved HTML report

Open a report in **Tools → Artefacts**. The reader shows headings, paragraphs, lists, quotations, preformatted code, simple tables and native `details` disclosures. Tap a section or page link to follow it within the same saved revision. **Back** restores your place, including the illustrated step and open disclosures. **Contents** lists published sections on the entry page, saved pages and images you can inspect at full size. **Copy text** includes other steps and collapsed text. **View source** shows the original page for inspection and copying.

For an illustrated walkthrough, put two or more consecutive `figure` elements in the same container. Give each one a saved raster `img` with useful alternative text followed by a `figcaption`. The reader presents one illustration at a time with previous and next controls. Add a literal ID to each figure to make individual steps linkable. A script-driven report can provide the same structure inside `<noscript><article>…</article></noscript>`.

The scanner reads strings and the Angular template owns every element. Only literal fragments such as `#results` and relative paths such as `notes/method.htm#runs` can become navigation controls. Paths resolve from the current saved page and must match a file in the verified bundle. Images use only the saved raster bytes. External links, encoded URLs, query strings, author CSS, forms, scripts, frames, SVG and script-generated content are unsupported. Other markup may be flattened or omitted.

The reader stops at ambiguous markup or its work limits (512 KiB per page, 8,192 scanner iterations, 64 attributes per tag, 2,048 nodes and 24 levels). Up to four inline pictures or sequences can be mounted at once. Check **Contents** for other images and use the exact source for incomplete or unsupported pages.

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

For Files, use private port `4469` in both commands, the same mutex, `scripts/desktop-capture/scenarios/phone-save.mjs` and an empty output directory under `artifacts/`. The gallery supplies synthetic inspection and native status replies. The trial uses trusted clicks and keyboard input, rejects scripted saves, checks route and generation changes, and simulates a picker return. It does not open an OS picker. The separate locked `phone-host` tests exercise the real loopback gateway, private reads and native event protocol.

For the saved report trial use port `4458` in both commands, substitute `scripts/desktop-capture/scenarios/phone-report.mjs` and choose a fresh output directory under `artifacts/`. The scenario loads the local `preview/phone/viewers/reading` fixture, checks the keyboard and step transitions, follows a section and saved page, returns with Back and compares the copied source to the original.
