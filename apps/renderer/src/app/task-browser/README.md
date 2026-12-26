# Production task browser

`TaskBrowserComponent` integrates `BrowserView` through the existing
`WorkspacePanels` browser slot. Its lifetime follows **project → task**, independently
of the selected conversation. Questions and error reports capture scope/task/session
and stage context in that session's explicit composer. They never send prompts.

Hovering a task reads existing pages through the optional
`taskBrowserPreview(scopeId, taskId)` bridge. Main checks the calling window and
its current scope. It looks up an already open host in that window. The reply
contains at most twelve HTTP(S) tab labels and addresses with queries and
fragments removed. An available native page can supply one 320 × 180 JPEG
thumbnail, capped at 48 KiB. Page changes discard the image and suspended hosts
can return metadata alone. Thumbnails stay in the human renderer. Listing
previews preserves the active browser, tab control and viewer leases.

Selecting a tab from a preview supplies a one-shot `tabLink` with its exact
scope, task and tab ID. A closed tab produces an inline message. The component
emits `tabLinkHandled` once the target has been reconciled. A chat request to
pick an element waits for the matching task's read and expires if the user
changes conversations or leaves the browser.

Returning a detached tab first reveals its task in the source window, including
across projects. The receiving browser confirms the scoped tab and return ID
through `taskBrowserReturn` once mounted. A stale or missing confirmation
leaves the companion open so the user can retry.

Opening an empty browser creates one user-owned start tab. The + button and
Command/Ctrl-T create the same tab immediately and focus its address bar; Enter
navigates that tab and removes focus from the address bar. An empty address keeps
focus for typing. The trusted start page also offers discovered task servers.
No website, guest or remote Chromium process starts until navigation. Existing
tabs survive panel/conversation changes. Closing the last tab leaves the New tab
action available; returning to the empty browser creates its default again.

Page navigation, appearance and recovery do not disable New tab. The store tracks
tab collection mutations separately from other pending operations, and discards
pending counts with the selected task's lifetime. Switching remote tabs revokes
the old presentation immediately; that page owns its remaining native cleanup.

Machine hosts advertising `canRecover: true` expose **Force reload page** in
Browser Tools. This explicit human action closes the stuck page engine, retains
the task profile and tab ID, and loads a fresh document. Unsaved page changes are
lost; queued input and automation are never replayed. It is independent of the
old engine's input receipts and is unavailable on older hosts or local-only tabs.
Ordinary Reload retains its existing behavior.

Tab labels follow the page title, including live title changes, in both local and
streamed browsers. Titles are normalized and bounded to 200 characters, with the
location as fallback and “New tab” for an empty tab. They are human-facing only:
navigation persistence does not include page titles. Code-first agents can
explicitly read titles on tabs they control.

## Agent requests

The browser accepts task-owned `agentRequests` from the typed host state.
`BrowserAgentRequestsComponent` renders their messages and emits named
complete/cancel/pick commands. New requests open the Browser panel without
moving keyboard focus. Requests are attached to the creating conversation;
returning control never uses whichever session is currently selected.

Action requests let the person work in the page and confirm completion. The
requesting agent can also reacquire the page at any time unless explicitly
blocked; that cancels pending help tickets and selection in the linked group
rather than marking the human work complete.
Element requests require Select element, a non-activating click, and Confirm and
return. The host checks ownership and document/frame identity at confirmation and
when the agent consumes the locator. Selection values are withheld from the
agent until confirmation; field values are never part of the selection payload.
Controls remain usable while selection input is paused. Opener-linked popups
share this control boundary: takeover revokes the group and explicit handoff
returns the group to the authorized session. Unrelated pages stay independent. Expiry, cancellation or
page closure clears the picker. Tickets survive a code worker reset, expire after
ten minutes and never send a prompt or replay an interrupted script.

See [scoped Playwright and human tickets](../../../../../docs/browser-playwright.md).

## Rendering and composition

Remote tasks default to remote tabs. The chevron beside + offers **New remote
tab** and **New local tab** without replacing existing pages. + and Command/Ctrl-T
retain the remote default. Local tabs embed on this device, use a separate local
profile and route HTTP, HTTPS and WebSocket connections through the task server.
Their laptop icon and compact **Local · Proxied** toolbar control expose
location without a banner. Hover/focus explains routing and agent exclusion;
click opens Browser tools. Local pages omit handoff, picking and error-sharing
controls, and the main host rejects those operations, agent code and mailbox
commands. They never enter the backend browser's tab collection or profile.

`canCreateLocalTabs` is a main-issued capability. The optional human `new-tab.location`
intent is consumed in main; older strict runtimes receive the original `new-tab`
command. Each tab carries optional `execution`, `agentAccess` and `routing`
metadata. Native/stream capabilities describe the active engine, including in
companion windows. Machine agent work remains independent of the local viewer.

Local tasks continue to offer Local only. The legacy task-wide configuration
operation remains supported for empty browsers, with separate profiles. Remote
Local · task proxy now routes all supported web connections through the server;
remote Local retains device networking. Both are unavailable to remote agents.
Local task code-first agent tabs retain app-owned sandboxed offscreen views and
the existing stream surface, including when the panel starts hidden.
See [the architecture review and extension boundaries](../../../../../docs/task-browser-architecture.md).

Desktop-hosted tasks use a real Electron guest `<webview>`. `EmbeddedPageComponent` creates
only the fixed element; main issues its task profile partition and bootstrap identity,
validates `will-attach-webview`, forces hardened preferences, and adopts the exact
contents through `taskBrowserAttach`. There is no page preload, Node, app bridge,
nested guest, arbitrary renderer webPreferences, or renderer network permission.
This guest mode is an explicit product choice; the app CSP remains restrictive.

The guest stays in a stable DOM slot, so normal app DOM menus, dialogs, picker
rectangles and agent targets compose above it. No native child view covers app
controls. `NativePageLayout` measures visual placement and the separate logical
CSS viewport: modal recession scales the page without making the site responsive
again. `BrowserSurfacesComponent` converts window bounds into the containing
panel's transformed coordinates. Phone width, app zoom, expansion and interrupted
motion use the existing shell/Fold motions. Inactive guests remain mounted offscreen,
inert and without input; hidden panels also stop page audio and frame production.
While shown, the layout owner samples each animation frame during geometry motion.
Resize, visibility, overlay and ownership changes request a fresh sample. A
stationary page renews its layout lease every 250 ms. Blank start pages and
detached-tab placeholders have no page to place and do not renew a lease.
Informational tooltip panes remain transparent to gestures and do not gate page
input, even when they overlap the viewport. Menus, dialogs and interactive overlay
panes retain their input gates. Closing them restores the current layout lease.

A remote backend hosts real sandboxed Chromium. Main owns its private transport,
viewer lease and credentials; the renderer receives only typed state and bounded
H.264 access units (JPEG on older hosts or codec failure). Remote pages always use `BrowserStreamComponent`. The
legacy local stream IPC remains compatible but is not exposed in Browser Tools.
The streamed display has one decoding frame and a bounded video delivery window. Explicit
acks, adaptive resolution/quality and host backpressure avoid growing a frame queue
on slow links. A typed, bounded input lane coalesces motion/scroll, preserves key
and text order, and drops queued work on hidden/disconnected/changed authority.
IME, Unicode, editing and clipboard use narrowly typed human-only adapters.
Neither pixels nor input are persisted or logged.

`BrowserHumanInput` owns DOM gestures and composition; `BrowserInputLane` owns
bounded delivery and authority. Composition updates coalesce until their commit,
AltGr/Option characters retain native text entry, and undo/redo use editing intents.
Pointer capture cancellation and focus loss release held input. Motion coalescing
preserves button/modifier changes; wheel coalescing preserves the target and modifiers.
The host owns a separate page input lane and cancels/releases held gestures when
the presentation hides, resizes, navigates or hands control away. Blink editing
commands keep undo/redo/select-all independent of the remote host's operating system.

The display reuses its canvas backing store until dimensions change. Task changes
and hidden presentations clear old pixels; asynchronous JPEG/video output cannot
paint into a replacement task. Frame receipts retain the originating task identity.
Decoder support checks, output callbacks and errors are guarded by decoder lifetime.
These changes keep the existing wire contract, including older JPEG/HTTP hosts.

`scenarios/browser-stream.mjs` exercises the production stream component in the
`/browser-video` preview with actual Chromium pixels, managed FFmpeg H.264, trusted
keyboard/IME input, both themes, a narrow reduced-motion view and display pause.
It uses an isolated preview bridge; it does not establish external SSH behavior.

## Driver ownership and privacy

Each tab has one authoritative driver and a monotonic generation. User-created
tabs start with the user; agent-created tabs remember their session. Explicit
`browser.page(tabId)` or legacy `browser.tabs.get(tabId)` can acquire available
task tabs without a user handoff. Agents cannot seize another conversation's
controlled tab or close user-created tabs. Ordinary page input, focus and
navigation interrupt current agent work but allow fresh acquisition immediately,
without a human/agent mode switch. **Block agent** explicitly pauses the entire
opener/popup group until backend-authorized **Allow agent**. It is available in
the activity bar while the agent works and in Browser Tools for idle tabs.
Pending help tickets are cancelled when the agent reacquires the group. Native
site dialogs and authentication still require normal resolution. Code reset and
presentation changes do not clear a block. UI-only rehosting/resizing invalidates
old handles but allows fresh acquisition.
Native `before-input-event`/`before-mouse-event`, or the remote host's first human
input, revokes agent authority before accepting interaction. Every awaited action
rechecks its generation, task, visibility, viewport and navigation. Menus, motion,
layout changes, task switches, crashes and disconnects invalidate stale work.
An uncertain action is never retried or replayed automatically.

Agent steps/targets are trusted app overlays in **page CSS coordinates**. They do
not grant authority and are cleared when their coordinate generation changes.
Code-first `browser.step` publishes the current phase and status. `browser.cursor`
publishes `agentCursor` and optional `agentHighlight`; genuine pointer input also
updates cursor metadata. The owner maps both through the same streamed viewport
conversion used by picked/hovered elements, including phone and companion views.
The presentational view animates position and one-shot pulses; no page markup,
custom styles, delay or extra renderer/platform capability is involved.
The MCP surface is `browser_run` plus `browser_reset`; the old `task_browser`
tool is removed. The [code-first browser guide](../../../../../docs/browser-agent.md)
describes the shared execution engine, page-scoped CDP, bounded AX snapshots,
CSS/ref targeting, native input, inline images and incremental console/network
observations. `agentCode: 1` advertises this policy. The `privacy` field keeps its
legacy wire value for older consumers; UI copy follows the capability. Older
hosts continue to show the metadata-only policy.

Tabs withhold reads and writes until acquired or handed back. Once controlling a tab, agents
can read and change page content, including editable fields; no secret masking
is promised. Agents cannot close user-created tabs. Code state is confined to
the authenticated task/session, and ownership epochs invalidate old handles.
Timeout and cancellation stop code without closing the browser; accepted actions
are never replayed. The mailbox negotiates code support, long-polls for commands,
keeps heartbeats independent of execution and bounds replies. The legacy mailbox
still returns only allowlisted metadata. Debug logging that could expose page
data continues to fail closed.

Machine hosts advertising
`workflows: true` adopt popup pages into the same task context, retaining cookies,
`window.opener`, `postMessage` and site-driven close for OAuth. A popup from the
active page selects its new tab; background popups do not replace another selected
tab. Closing a selected popup returns to its surviving opener. The twelve-tab cap
and network policy still apply. Local native popup behavior remains unchanged.
Unsupported site flows retain Open outside, which uses a separate browser profile.

The human picker consumes page input without activating the target. Its shared
hover reader publishes only a tag and bounded viewport geometry to the human UI.
Pointer motion and wheel scrolling remain live in point mode; clicks select without
activating the page. Hover reads coalesce outside the ordered input lane and publish completed samples
through continuous motion, at most once per 32 ms. A stationary pointer reconciles
layout every 200 ms. Slow/failed reads back off up to two seconds, and only one
underlying command may remain outstanding, including after cancellation. Reads
expire after 200 ms, and stop on exit, cancellation,
capture, hidden presentation, navigation or control changes. Older hosts may omit
hover metadata. Out-of-process frames may highlight their embedding element;
the explicit selection still resolves the target inside the frame.

Main-document/open-shadow picks use the direct capture path; framed picks use
the shared Playwright inspection worker, which resolves frame paths and
captures actual browser pixels with surrounding context before hiding/pausing
the page. Closed roots stay opaque. The selected reference has viewport CSS
geometry, a document identity, and a bounded JPEG snapshot. Selection and capture
share viewport/navigation/ownership guards; capture feedback does not resize the
page. Agent clicks do not gain human-only inspection or source detection.

Main-document source hints reuse the shared browser-inspection runtime: React,
Svelte, Angular, Vue and framework-neutral development markers. Framed/shadow
source hints may be unavailable. Page-reported source is always untrusted and
never grants filesystem access. Missing source does not prevent a visual reference.

A manual pick stages the snapshot in the original selected session as soon as it
is captured and drops its pin at the composer caret; nothing is sent. The browser
runs `BrowserView` in `pin` mode, so no question card appears. `beginElementPick(tabId?)`
arms the picker for the composer's `@` command and chip Pick again,
on the named tab or the current page. Arming and cancelling keep the current
document and live display; selecting the current tab does not rehost it.
The conversation's ElementPin chip owns the
preview; selectors and geometry remain outside the textarea. Older engines
without capture explain the limit. See the visual-element contract below.

Errors retain counts only, capped at 999. **Send to agent** is an explicit composer
intent. The optional “Share error counts during agent work” setting exposes those
counts only while that session owns the tab; it never injects autonomous prompts.

## Resources, storage and navigation

Each window retains at most four tasks and each task twelve tabs. A task's tabs
share one persistent Chromium profile for cookies, localStorage, IndexedDB,
service workers, cache storage and normal web APIs. Profiles are isolated by
backend destination, task incarnation and browser location, and survive task
eviction, conversation changes and app restarts. Local profiles live in Electron's
private application data; task-machine profiles live in that backend's application
data. Closing a tab destroys its page; eviction closes pages and network resources
without clearing site data. A local profile has one owning app window at a time,
so another window cannot replace its task network policy. Switching
conversations or panels retains live history, forms and scroll. Returning to a
retained remote task preserves its live page and current agent ownership. Navigation
keeps the existing page visible while Chromium loads the next document; loading
status stays in browser chrome rather than replacing the page.

Bounded metadata stores only committed HTTP(S) locations (without query/fragment),
selection, width and creator provenance. Failed navigations and download attempts
are never restored as documents. Reopening after destruction restores lazy tabs
with user control and the same site profile; queued actions never resume. Task/repository identity and actual
SSH configuration distinguish recreated tasks/edited destinations.

The task-owned SOCKS connector preserves logical origins, TLS, CORS and WebSockets.
Explicitly opening a task port grants its connection; stdout port discovery is a
suggestion, never network authority. Unknown loopback, private LAN/rebinding and
application control destinations are blocked. Remote display browsers access their
host's task server, never desktop localhost. Open outside acquires an owned SSH
forward where necessary. Permissions and client certificates are denied; TLS
validation, browser sandbox and web security stay enabled. Self-signed development
servers need a valid trust setup.

Main and host own debugger attachments, contexts, sockets, installer processes,
observation listeners and timers. Frame payloads cap at 3 MB; decoding also checks
JPEG dimensions before allocating. History caps at 100 entries. Layouts carry a
presentation epoch and monotonic sequence; a 750 ms heartbeat makes hidden or
unresponsive app surfaces noninteractive. Remote viewers have exclusive leases,
a thirty-second heartbeat expiry independent of retained task execution. A competing
viewer gets a visible conflict and explicit Reconnect, never silent takeover.

Explicit Reload after a crashed or closed local engine retains the tab ID, order,
width, theme, network setting and companion placement. Main issues a fresh blank
guest identity for the replacement engine; the renderer replaces that guest while
keeping the tab stable. Ordinary site navigation and layout updates retain the
existing guest. Closing a companion tab destroys its engine directly, and closing
a restored active tab starts the next lazy page. Picker exit clears native input
interception together with the visible picker state. Capture blocks subsequent
page gestures until its pixels are settled, retaining the locked ring and hint
without resizing the page. Failed visual captures remain armed for another click.
Optional development source hints can delay image delivery by at most 250 ms.

Location changes prepare the target before replacing the current host, then
recheck task selection, tab identities, control generations and loaded/pending
pages. A concurrent user action cancels the replacement. Companions pin their
task owners; when all four retained task slots are pinned, opening another task
browser reports capacity instead of silently exceeding the bound.

## Capabilities and extension boundaries

Hosts advertising `webAuthn: true` can relay explicit WebAuthn registration and
sign-in to the viewing device. A main-owned sheet (`PasskeyAsk`) names the
requesting origin and asks first;
ceremony options/results stay in main and the private viewer transport. No
renderer control or credential access is added. See [WebAuthn architecture and
native authenticator limits](../../../../../docs/task-browser-webauthn.md), including
unsupported security-key PIN entry and arbitrary macOS synced passkeys.

Theme and slow-network tools use private, fixed CDP commands, with no CDP bridge.
Local guests support native accessibility, audio, file inputs and user-initiated
OS downloads (two concurrent, 32 MB each); agent downloads require the user.
The remote display does **not** relay audio, page accessibility or device
permission prompts. On capable hosts, site requests appear above the page:
alert/confirm/prompt/beforeunload dialogs require a human response; prompt drafts
remain local until confirmation. `BrowserSiteRequestsComponent` renders the
request bar and the `SiteDialog` design (see
`docs/design-system/project/components/SiteDialog/README.md`). It names the
asking site from the tab's `pageUrl` because runtime dialogs carry no frame
origin, so a cross-origin iframe's dialog shows the tab's site. Leave prompts
show fixed copy instead of site text. Uploads use the desktop's native file picker
and downloads require its native Save dialog. No renderer filesystem paths or
file bytes enter IPC or agent observations. Older hosts omit the capability and
retain the update/Open outside explanation.

Transfers use the viewer-authenticated private HTTP transport, with 48 KiB
chunks, at most sixteen files per upload, a 32 MiB total task upload budget,
two concurrent uploads, and two retained downloads of at most 32 MiB each.
Chromium download progress cancels oversized/slow responses. Pending site requests
expire after five minutes. Navigation invalidates dialogs/choosers; completed
files may still be saved after navigation. Viewer loss, engine failure, tab/task
closure and explicit cancellation release requests and temporary files. Transfers
are never resumed or replayed after disconnect. Saves write a sibling temporary
file and replace the chosen destination only after all bytes are validated.

Stream surfaces carry an allowlisted CSS cursor keyword, with custom cursor images
reduced to their keyword fallback. Hosts advertising `pointerLock: true` publish
page lock state. The user explicitly clicks **Use pointer lock** to grant the
viewing canvas relative motion; Escape releases both ends. Main permits this only
for a trusted app main frame with a visible, interactive, human-owned locked stream.
Hidden pages, navigation, handoff, focus loss and disposal release the lock.
When a surface includes `pointerLockEpoch`, local consent and relative motion
are bound to that host acquisition plus the displayed task/document/control
identity. A changed identity releases local lock and discards queued old motion;
an old unlock cannot release a newer host acquisition. Task switches never route
the former task's unlock through the new surface. Legacy surfaces omit the epoch
and retain their original input shape. Consecutive relative deltas sum only
within the same epoch, buttons and modifiers. One reserved cleanup request lets
Escape reach the host even when all ordinary input credits await receipts.
Late receipts for released motion cannot interrupt a fresh acquisition; a new
explicit **Use pointer lock** gesture can resume interrupted input without replay.
The host observes real Chromium lock state in isolated frame contexts and checks
the owner with bounded reconciliation outside ordered input. A stalled receiving
page may still delay native delivery or cause its lock to expire; see the
[host ownership and ordering contract](../../../../backend/src/desktop-browser/README.md#pointer-lock-ownership-and-input-ordering).
Unsupported controls do not silently succeed. No web/mobile
client ships in this foundation; remote desktops use the same private runtime
protocol. A future web/phone client can implement the presentation/transport
adapter behind an authenticated gateway without changing the task/driver contract or exposing generic HTTP/CDP.

The workflow footer keeps one DOM/geometry identity when user input takes over.
Its progress row reserves height even before a total is known; existing error
counts stay visible in the workflow controls during agent work. Ownership changes therefore do not move
the page between mouse-down and mouse-up. Native pages can finish an already
accepted human release during visible chrome motion; hidden pages remain gated.

Human input queues cap at 512 unsent events / 65,536 queued text code units.
The larger event budget retains fast typing during a long receipt stall; normal
focus on an already healthy page preserves queued writing. Input does not wait
for fresh video on a stable document and viewport. Up to 32 ordered events and
65,536 text code units travel per batch, reducing typing round trips without dropping browser
key events. Hosts advertising `inputWindow: 4` serialize complete batches and
allow four outstanding writes to absorb network jitter; older hosts retain one.
Compatible single relative moves may overlap native receipts; other input and
complete batches remain ordered barriers.
Clipboard commands travel separately as barriers, preserving copy/paste order.
Queue pressure or uncertain delivery requests held-state cleanup on capable
hosts. Typing stays stopped until fresh interaction; cleanup never replays input.
Document replacement, authority changes and unknown outcomes discard queued work.
Following uncertain delivery, fresh state alone does not resume typing: the user must click
the page, make a fresh wheel gesture, or explicitly Focus page. Only that new
gesture is delivered; failed batches and queued typing/scroll are never replayed.
Document/viewport changes still invalidate coordinates and queued input; this is
distinct from an ordinary video-frame delay. The bounded buffer is not an offline
editor and does not preserve typing across document replacement or an unknown
delivery outcome.
On current remote hosts, a site's history/fragment update within the same document
preserves human gestures, queued input, cursor and display epoch. A panel may
therefore change the URL and fetch data without pausing the page's controls.
Such route changes still clear agent targets and invalidate pending agent actions.

A crashed/disconnected remote engine requires explicit Reload. The task preserves
safe locations/provenance, revokes old ownership, replaces its closed context/page
and returns user control. A failed old agent launch cannot destroy a tab the user
has taken over. Pending picker/clipboard observations check navigation and owner
again before applying their result; private picker targets produce visible feedback.

Legacy popup/dialog notices retain their originating tab ID. Open outside uses that
captured resource even after selecting another tab; closing it clears the notice.
Completed downloads similarly retain their initiating page identity and never
publish OS save paths. Unowned popups are closed without suggesting an unrelated
tab as the destination.

## Detached tab windows

Drag tabs along the strip to reorder them, or use Alt+Shift+Left/Right while a
tab is focused. Drag a tab vertically out of the strip to open its companion;
the existing window button remains available. Local and remote engines own tab
order and persist it with safe navigation metadata. Moves use a stable insertion
anchor, preserve page/driver/selection identities, and reject closed anchors
without partially mutating order. Rehosting and returning keep the same position.
Older remote hosts omit `canReorder` and retain ordinary tab selection/detaching.
Companions cannot reorder the source task's tabs.

`TaskBrowserComponent.windowContext` supplies bounded project/task/branch/machine
labels, stage and hue. With the optional bridge capability, **Open tab in new
window** opens the selected tab through named, scope-bound IPC. `BrowserWindowComponent`
is the dedicated lazy `/browser-window` route. Its `Project / Task` title-bar
control reveals the owning task using a bounded navigation window; the centered
machine island remains on wide windows, and Return tab is one icon. Task labels
are presentation data, never resource authority. `/browser-window` in the isolated
component preview exercises the same component with a preview-only provider.

Each companion is bound in main to one source window, backend scope, task and
existing tab. No IDs from route parameters establish ownership. It can neither
create nor control sibling tabs. The panel retains its tab and offers Show window
and Return tab. Native close returns the tab; explicit Return also reveals its
task. Other tabs remain usable. Missing/closed tasks and changed source scopes
leave an inert Task unavailable surface instead of silently closing the window.
At most twelve companions are open, and their tasks are pinned against eviction.

**Local moves reload the page**, retaining the same tab ID and persistent task
profile (including sign-in). Electron cannot adopt an already attached guest in
another renderer. Rehosting never reads or copies forms/page text/storage into
application state. Unsubmitted forms, scroll and live document state do not carry
across. Both documents use hardened, main-issued native guests. Returning also
reloads; it invalidates prior input generations and restores user control.
Remote companions share the existing private viewer lease and live task pages,
with separate bounded viewport, frame receipt and input state per tab. Hidden
source panels do not disconnect a visible companion.

Guest cleanup captures the webContents reference before native close; accessing
`window.webContents` after `closed` can throw. Companion listeners, pending guests,
frames and scope subscriptions are released by their creators. Entry and explicit
return use token durations and reduced-motion handling; page input waits for
stable geometry. The detached production route is covered by
`apps/desktop/test/browser-detached-native.cjs` within the Electron smoke.

## Remote channel and background execution

Remote hosts advertising `streamVersion: 1` use one private main-owned WebSocket
for frames, input, layout and state events; older hosts retain HTTP fallback. The
renderer uses the same narrow bridge and display acknowledgments. A remote task's
live tabs, network and agent control survive viewer disconnect/desktop exit while
the remote daemon stays alive. Agents can start their own runtime tabs without a
viewer. Backend restarts restore profiles and safe locations, not live documents
or automation grants. Finishing a task closes its machine browser and destroys its
local tab guests, including hidden tabs and tabs in companion windows. Companions
show Task unavailable. The desktop checks the state of its cached task browsers
even when they are unselected. If it cannot verify task availability for about
30 seconds, it releases the browser. Reopening can restore saved locations and
the persistent profile.
See [the design and feature roadmap](../../../../../docs/task-browser-streaming.md).

Hosts advertising `videoStream: 'h264'` use bounded pushed Annex B packets and the
same typed frame event. `BrowserVideoDecoder` validates baseline SPS bounds, owns
one WebCodecs decoder/output and resets on a keyframe epoch. The component draws
and closes each `VideoFrame`; a failed decode sends an optional false receipt so
main selects JPEG for that presentation. Legacy five-argument receipts and JPEG
hosts remain compatible. The isolated `/browser-video` preview accepts externally
encoded fixtures for native capture; it adds no production bridge/test hook.
Codec discovery and decoded output each have a two-second deadline. Stream
replacement, task changes and destruction cancel pending discovery too, so a
stalled GPU capability query cannot retain the paint lane across JPEG recovery.

`videoWindow: 8` optionally enables a larger bounded delivery window. Main sends
the new start field only to hosts advertising it; older H.264 hosts retain their
original strict command shape and three-packet window. The backend adapts pixel
resolution while preserving frame metadata in logical page CSS coordinates, so
the input lane never treats an encoder quality change as a new page viewport.

New machine hosts attach `displayEpoch` to tab state and frames. The last picture
remains visible during navigation, but input waits for pixels from the current
document/viewport. Old queued packets retire their credits; future-epoch frames
reconcile metadata before presentation. Driver handoff and ordinary chrome
commands do not restart every display. After jitter, dependent video packets are
decoded in order while intermediate paints are skipped. Sustained backlog still
paints progress at a bounded cadence instead of waiting forever for an empty queue.

With `keyText: true`, printable key events include the local keyboard's text so
Blink honors a site's cancelled keydown. IME retains its explicit composition
path. Main's app keyboard interception excludes streamed page typing, including
Command/Control shortcuts and Option/AltGr. Copy/cut follows the focused frame
and open shadow input. These are bounded human-only operations, not agent
observation capabilities. Reload on a live engine uses Chromium reload semantics,
including fragment locations. Popup notices affect their originating tab.

## Stream startup and recovery

Every private-socket presentation first displays a JPEG, making current pixels
and input available while optional video discovery/encoding starts. Display
sequences stay monotonic across JPEG, H.264 and fallback; each codec retains its
own source receipts. A missing local renderer acknowledgment restarts that
display after five seconds, with a fresh stream identity. Task pages, driver
ownership and input are never replayed by this recovery.

Local screencast start/stop operations are serialized so a late stop cannot
freeze a newer display. A missing frame acknowledgment retires its credit and
restarts only that display. Remote frame-read deadlines similarly retire only
the read, keeping the control/state socket alive; input is never replayed.

The host captures every damage event and reconciles missed compositor updates
through a bounded restart of the same screencast while a reader is waiting. It
does not mix scaled screenshots with the live source. Static pages
do not need another animation or tab switch to reveal an input update. With the
optional `pointerExit` capability, leaving the canvas clears remote CSS hover
without blurring the site's input or cancelling a captured drag. Late input
receipts cannot overwrite a newer authoritative driver generation.

The native stream capture scenario now checks JPEG bootstrap before video
encoding, the actual H.264 decode receipt and trusted pointer exit, in addition
to themes, typing/IME, document epochs, narrow layout and display pause. Host
regressions inspect real streamed hover pixels and click side effects through
navigation and hide/show. These checks do not benchmark external SSH/WAN links.

Viewport changes serialize complete Chromium size/DPR updates and gate capture,
human input and agent actions until application finishes. A newer layout may
supersede intent, but cannot leave a partial device-metrics update behind. The
new control generation publishes together with its display epoch, and final
readiness publishes after the update. Regression coverage reproduces the former
stale-generation broadcast, plus an interrupted resize with a different DPR.

Commands await the task's viewer handshake, including the automatic first blank
tab. The first read uses the restored state directly. Concurrent refreshes reuse
an opening/live connection. Blank tabs do not start pixel reads. Idle cleanup
waits for pending commands, including cold navigation before the first layout.
After a new blank tab opens, its viewer stays warm for five seconds for address
entry. Explicit suspension still releases an unused viewer immediately.
Display-only interruption messages do not claim an
unknown action outcome. Dispatched commands and human input still require
inspection after interruption and are never replayed.

## Visual element mentions

Pointing at an element stages a first-class element attachment with its original browser crop and a numbered pin in the prose, rather than appending selector/geometry text. The additive `browserElements` chat and `elementSnapshots` browser capabilities preserve older hosts. See [capture, delivery and recovery](../../../../../docs/browser-element-mentions.md) for the shared snapshot model, untrusted metadata, image association, ownership and limitations. Source hints remain optional.
