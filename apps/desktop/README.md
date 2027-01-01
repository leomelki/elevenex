# Elevenex desktop

Use `pnpm desktop:dev` from the repository root to develop the desktop app.

The normal route now starts on machine Home and supports local, SSH and
[Elevenex Connect](src/connect/README.md) machines. Signing in keeps this computer private.
Choose **Machines → Account → Add this computer** and confirm remote shell access
to share it with approved devices. No SSH login or inbound port is required. See the [Linux server
guide](../../docs/linux-server.md) for unattended servers. First-run completion is stored atomically in
`machine-preferences.json` under the desktop application-data directory. Ordinary
windows start on passive Home; explicit card/new-window requests prepare and open
their selected machine. See the [production flow boundaries and current scope](../renderer/src/app/machines/application/README.md).

The supplied brand book and tokens live in `docs/design-system/project/`.
The renderer implements the designed shell and reusable component families.
See [renderer architecture and usage](../renderer/README.md) for APIs, ownership,
and the isolated interactive component preview (`pnpm desktop:preview`).

Once a configured machine is ready, the connected workspace loads projects,
tasks and sessions through the scoped renderer HTTP client. It includes
project creation/settings, task creation/preparation/recovery, task stages, safe
git operations and close/reopen flows. Selected sessions render streaming chat
with tool activity, decisions, queue controls and retained drafts. The [Changes review](../renderer/src/app/task-review/README.md) opens from the Changes panel or a completed reply. Browser uses a task-owned hardened local guest or remote Chromium stream with agent acquisition and explicit user Block agent/Allow agent controls;
see [code-first browser automation](../../docs/browser-agent.md) and
[the production browser boundary and privacy policy](../renderer/src/app/task-browser/README.md).
Apps shows desktop programs and Android devices that agents started for a task, and lets you use them. See [task apps and what a machine needs for them](../../docs/task-apps.md).
Artefacts collects agent-published snapshots, charts and documents in a task-owned viewer with revision links and chat references. See [publishing and viewing artefacts](../../docs/task-artefacts.md).
Code provides a genuine task-confined web workbench; Terminal supplies real task-owned user shells and project scripts. See [Code architecture, distribution and recovery](../renderer/src/app/code/README.md), [terminal ownership and recovery](../renderer/src/app/task-terminal/README.md), [chat ownership](../renderer/src/app/session-chat/README.md)
and the [workspace guide](../renderer/src/app/workspace/README.md).
The app talks to an engine written in Rust: see [its architecture](../engine/ARCHITECTURE.md).
For the local machine it is part of the app, and the app brings the same engine to
servers, see [servers](REMOTE_DEVELOPMENT.md).

## Phone access

Use **Elevenex Connect** in the native phone app. For installation, see the
[iOS device guide](../ios/README.md#device-and-distribution) or the
[Android build guide](../android/README.md#build-locally).

1. On the computer you want to reach, choose **Machines → Sign in**. Choose
   **Add this computer**, confirm **Allow remote access** and keep Elevenex running.
   This gives approved devices shell access as you. Leave other computers private.
2. In the phone app, use the same Google or GitHub account. On an already
   approved computer open **Machines → Review access** and choose **Review**.
   Compare the device code on both screens. Only if it matches, confirm on the
   phone and approve on the trusted computer.
3. Open the shared computer in **Machines** on the phone. To remove the phone's
   access to all shared machines, use **Machines → Account → Revoke…** beside
   that device. **Stop sharing** instead closes incoming Connect access to
   this computer for everyone. See [Connect](src/connect/README.md).

### Optional web browser access

**File → Pair Web Browser…** and **Revoke Web Browser Access…** also appear
in the tray. They control a separate, temporary browser session on a private
HTTPS site. Neither command changes Connect membership or sharing. The
[browser setup guide](../../docs/phone-host.md) covers certificates, shortcuts,
the existing `phone-host.json` profile, access limits and the disposable trial.

## Antigravity

Install the [official Antigravity CLI](https://antigravity.google/docs/getting-started#download-and-install)
on the machine that runs the Elevenex engine. For an SSH machine, install it
under the same remote account that runs the engine. Confirm that `agy --version`
works, then sign in with `agy acp --login` from a terminal on that machine.
Choose **Antigravity** in the harness picker of a new session and send a message.

Elevenex uses [Google’s ACP interface](https://antigravity.google/docs/ide/extensions/acp/).
Antigravity owns authentication, tool execution and its native helpers. Elevenex
relays messages you submit in desktop chat, renders decisions, and restores
the conversation after reconnecting. Follow-ups wait in the queue and can
steer an open prompt on agy 1.5 or later. Activity shows background commands,
scheduled wakeups and read-only subagent batches when native records are
available. Tool completions and replies from background work are saved in chat.
The model picker discovers available models and their advertised thinking levels before
the first message. Use the composer’s **Plan / Code** switch to set native
planning mode. In Code, choose **Ask first**, **Accept edits**, **Auto**, or
**Full access**. Auto appears when the installed CLI advertises it for the
account and terminal sandbox on the machine running the engine. Full access
approves tool requests once as they arrive. Antigravity’s own restrictions
and questions still apply. Elevenex saves both choices per conversation and
applies them before the next turn.
See [Antigravity execution modes](https://antigravity.google/docs/cli/modes).

Elevenex names new Antigravity sessions in the background from their first
message and keeps any name you choose. If a dedicated title request is
unavailable, the sidebar uses Antigravity's reported title or a short excerpt
of your first message.

Antigravity sessions get the same Elevenex MCP tools and session identity as
other harnesses. The installed `agy` must advertise HTTP MCP support in ACP
worker mode (`--process-per-session`) to connect these tools.

Desktop chat, agent assignments and automatic completion notices use the same
unmodified `agy acp` connector. The installed CLI owns credentials and model
calls. [Google Antigravity terms](https://antigravity.google/terms/)

## Run

Use Node **22.22.3+**, **24.15.0+**, or **26+**. Node 24.12 is too old for this
Angular version. Install with the repository's pinned pnpm:

```sh
pnpm install
pnpm desktop:dev
pnpm desktop:preview
pnpm desktop:build
pnpm desktop:test
pnpm desktop:lint
pnpm desktop:package
```

The standard names also work from this directory:

```sh
cd apps/desktop
pnpm dev
pnpm build
pnpm test
pnpm lint
pnpm package
pnpm package --mac
pnpm package --win
pnpm package --linux
```

`dev` serves Angular on loopback port 4300 (override with
`ELEVENEX_DESKTOP_PORT`), opens Electron and reloads renderer changes with
Angular HMR. Main/preload/shared changes compile before Electron restarts.
Type errors leave the previous app running. Stop development with Ctrl+C.
The Angular dev server bundles `@elevenex/shared` with the renderer so workspace
package rebuilds and branch updates can add runtime exports without a lockfile
change or a manual Vite cache reset.

`desktop:dev` also builds the engine of this checkout with Cargo. Install
[Rust](https://rustup.rs) for that (stable, 1.95 or newer); the first build takes a
few minutes. A change under `apps/engine/crates` builds it again and restarts the
app; an engine that does not compile leaves the running one alone. Each build is
started from a folder of its own under `.stage/engine/`, because a running program
cannot be replaced on Windows. Beside it is a link to `.stage/browser-host/`, the
[Node program](../browser-host/README.md) that runs browsers no window shows; the app
gives the engine its own Electron as Node for it. Packages carry the same folder in
`resources/engine/`, without ffmpeg: on this computer pictures are cheap to send. What the engine keeps is in
`~/.elevenex/desktop-dev/engine/` (see [data locations](#data-locations)).

Engine development and test builds reuse compiled crates in each checkout's
`apps/engine/target`. Like CI, they skip Rust's incremental compilation cache
to limit disk use across tasks. Editing a crate can take longer to rebuild.
For repeated edits in one checkout, set `CARGO_INCREMENTAL=1` in that terminal
before starting development. Reuse the same target directory for checks and
tests within a checkout. When finished, run `cargo clean` from `apps/engine`
while no builds are running to reclaim that checkout's build output. If you
set `CARGO_TARGET_DIR`, check its location first since Cargo cleans it instead.

To develop against a server, add it in the app and connect. The app builds the engine of
this checkout for it, without Docker, and gives it a home of its own there. See
[developing for servers](REMOTE_DEVELOPMENT.md#developing-for-servers).

If the engine fails to start, open the machine card's **… → View error details…**
to read what it said last.

The launcher tells Electron which engine to start with `ELEVENEX_DESKTOP_DEV_ENGINE`.
Packaged apps ignore it and start the one in their resources.
`desktop:preview` remains the separate component gallery with preview fixtures.

`package` builds for the host platform by default. Explicit platform flags
select macOS DMG/ZIP, Windows NSIS or Linux AppImage/DEB. Artifacts go to
`apps/desktop/release/`. The engine is native code, so each platform is packaged on
its own OS. On Windows, NSIS cannot open files with long paths: keep the checkout
near the root of the drive, or package with `--win dir` to try the app without an installer. The release workflow supplies the signing credentials on the native runners.

We use **electron-builder** because its configuration covers all three
requested installer formats and the repository already uses it.

On macOS, the Electron Framework signature seals Chromium's localized
`locale.pak` data. The `mac.signIgnore` rule skips individual signatures for
those files through the framework's real and symlinked resource paths. Signing
them separately makes hundreds of timestamp requests. Keep the rule narrow
so framework code, helpers and the engine are still signed. The bundled
Elevenex Agent retains its separate signature and notarization.

Desktop and engine builds can use local GitHub Actions runner pools on trusted
branches. See the [local runner guide](../../docs/local-actions-runners.md) for
the WSL, Windows and macOS labels, prerequisites, and verification workflows.

## Desktop updates

The title bar's **Desktop updates** button is available on Home and in the
workspace. It shows an available build, download progress or a ready installer.
Automatic checks default to 30 seconds after launch and every six hours
thereafter. The switch is stored in the desktop profile under `updates/checks`.
Manual checks still work when it is off. Downloads start only on request.
Closing the dialog keeps them running. A completed download survives a quit.
A fresh check must match the pending build and verify its digest again before
it can be installed. A separate native confirmation warns about local work
before the normal editor backup and shutdown sequence.

Only packaged push releases opt in. The release workflow stamps the branch
(`master`, `main` or `feat/new-ui`) and workflow run number into the bundled
metadata and uses package version `0.1.<run number>`. Keep the release workflow's
run counter monotonic. Development, CI-only, manually dispatched and PR builds
have no channel. Older installations without this feature need a one-time
manual upgrade to a channel build.

- `src/updates/feed.ts` requests one successful push from GitHub Actions for the
  installed branch. A newer run with a different SHA must match the release
  manifest's branch, tag, build and SHA. A rollback should ship as a new push.
- `manager.ts` owns the timer, ordered snapshots, preferences and a single
  cancellable operation across windows. Downloads use the backend's bounded
  HTTPS transport and SHA-256 verification. The repository and GitHub hosting
  are trusted. A checksum alone cannot authenticate a compromised publisher.
- `application.ts` owns IPC and the handoff after confirmation. The renderer
  cannot supply feeds, paths, commands or digests. `install.ts` checks the
  staged file again. Windows opens NSIS with the Internet zone marker and
  requires a matching valid publisher on signed installations. Configure
  `WINDOWS_CERT_BASE64` and `WINDOWS_CERT_PASSWORD` for signed releases.
  Unsigned installations depend on GitHub and Windows policy.
- macOS uses the release ZIP, served briefly to Squirrel.Mac on a random
  loopback port and path by `mac.ts`. Squirrel validates the app signature
  and owns installation and relaunch. The DMG remains the manual installer.
- Linux replaces a user-owned type 2 AppImage atomically beside its original
  and relaunches. For DEB installs the system package handler owns upgrade
  and authentication. Reopen Elevenex after it finishes.

## Application icons

`elevenex-logo.svg` at the repository root is the source of truth. Run
`pnpm desktop:icons` after editing it (`pnpm icons` here). The generator uses
the installed Electron's Chromium SVG renderer, without downloading tools or
adding dependencies. It preserves the four traced paths and their pale fill
on a charcoal rounded square; macOS tray images use black paths on transparency
so the system can adapt them to either menu-bar theme.

Generated assets are gitignored under `assets/icons/` and
`../renderer/public/icons/`. They cover macOS Dock/Finder/About and DMG icons,
Windows executable/taskbar/shortcuts and NSIS install/uninstall/header icons,
Linux launcher/package PNG sizes, window and notification icons, the tray
(including Retina images), and renderer favicon/touch/Home icons. The tray
offers Show, New Window and Quit; closing windows keeps the existing platform
lifecycle (the tray does not keep Windows/Linux running).

Build, dev, preview and captures check source/tool/output hashes and regenerate
only when necessary. `pnpm desktop:icons --force` forces a render;
`pnpm desktop:icons --check` verifies freshness without changing files or
launching Electron. Commit the source SVG and generator; assets and their manifest
are generated locally.

## Layout

| Path | Responsibility |
| --- | --- |
| `apps/renderer` | Angular standalone renderer; no Node, filesystem, git or agents |
| `apps/desktop/src/main.ts` | Windows, trusted IPC, native theme and `app://` |
| `apps/desktop/src/window-chrome.ts` | Native window controls: size, colors, focus and theme updates |
| `apps/desktop/src/preload.ts` | Sandboxed `window.elevenex` bridge |
| `packages/shared/src/index.ts` | Serializable IPC contracts and bridge types |
| `scripts/desktop-shell.mjs` | Build, development and validation orchestration |
| `apps/desktop/src/backend` | Finding, starting and restarting the local engine; verified downloads for updates and servers |
| `apps/desktop/src/phone` | Optional web browser pairing, HTTPS policy, document scopes, task operations and WSS viewers |

Production uses `app://elevenex/`, with history fallback for routes, confined
asset paths and a nonce-based CSP. Development permits inline CSS for Vite's
style replacement; production permits neither inline scripts nor inline CSS
without its generated nonce. External HTTP(S) links open in the system browser.
App windows deny all permission requests and reject IPC from other origins or
subframes. The preload exposes named methods, never raw Electron objects.

Copy actions use `writeClipboardText(text)` through the trusted preload, with a
16 MiB UTF-8 limit enforced in main. Main awaits Electron's native system
clipboard write on macOS, Windows and Linux; it does not use Linux's separate
primary selection. Browser clipboard permissions remain denied, and clipboard
reads are not exposed. Copying is local to the desktop, independent of the
selected machine or its connection state.
The `clipboard.mjs` desktop-capture scenario exercises reply, code, branch and
original-page copy against the native clipboard in both themes, plus failure
and retry feedback. Run it with the component preview URL as described in the
[capture guide](../../scripts/desktop-capture/README.md).

Window state is saved asynchronously in `window-state.json` in the Electron
profile described under [data locations](#data-locations).
Shift+Cmd+N on macOS, or Shift+Ctrl+N elsewhere, opens another window.

**View → Toggle Developer Tools** inspects the focused window, in installed apps too.
The shortcut is Option+Cmd+I on macOS and Ctrl+Shift+I elsewhere, where windows show
no menu bar. Pages in the task browser and sign-in windows keep developer tools off.

### Window controls

Windows are frameless and each route draws its own title strip. The buttons stay
native: macOS traffic lights, and Electron's Window Controls Overlay on Windows
and Linux. This keeps Snap Layouts, the system menu, display scaling and
accessible names. `window-chrome.ts` owns their height, colors and the window
background shown before the first frame.

- Add a window kind to `STRIP_HEIGHT` when a route uses a different strip height.
- On Windows the overlay is transparent, so the strip behind the buttons shows
  through and dims with the rest of the window under a modal. Linux uses a solid
  `--canvas` strip.
- Symbols use `--ink`, or `--ink-muted` while the window is inactive. Contrast
  themes use the system's window colors.
- The palette repeats token values because main needs them before CSS loads. A
  test compares it with `tokens.css`.
- Renderer strips use `env(titlebar-area-*)` to stay as tall as the controls and
  clear of them at any zoom level.

## Local engine

Selecting the local machine starts one engine shared by all windows. Home and
SSH-only use can run without it. Closing a window does not stop it; quitting does.

The renderer combines document visibility with Electron's native window state.
Minimized and hidden windows pause workspace status reads, page layout
heartbeats and live status motion. Restoring a window refreshes its visible
workspace. The shared engine continues running agents and terminals.

### Data locations

Packaged and unpackaged builds never share mutable state, so a branch build
cannot save settings or migrate a database that an installed release cannot
read. `src/profile.ts` owns this choice.

| Build | Electron profile (settings, machines, window state, caches) | Root |
| --- | --- | --- |
| Packaged | `<appData>/Elevenex Desktop/` | `~/.elevenex/desktop/` |
| Unpackaged (`desktop:dev`, local launches) | `<appData>/Elevenex Desktop Development/` | `~/.elevenex/desktop-dev/` |

`<appData>` is Electron's application-data directory, for example
`~/Library/Application Support` on macOS. An explicit `--user-data-dir` replaces
the profile directory, and test launchers redirect `appData` to stay isolated.
An unpackaged desktop launched inside a task app run uses that run's profile
and its `runtime/` directory for the engine's data and remote archive caches.

Development and release builds can run side by side. Each build selects its
native application name and Electron profile before taking the instance lock
and starting services. A duplicate launch for the same profile focuses the
running window. Windows also shows the builds as separate taskbar apps.
Remote engines use [separate server directories](REMOTE_DEVELOPMENT.md#what-is-where)
for releases and development.

`engine/` in the root belongs to the local engine: its database, terminal output,
attachments and saved documents. Updates replace the program, never this data.
`data/` beside it is from versions before the engine. The first start takes over what is in it
(`apps/engine/crates/import`), only reads it, and does not start while such a version still runs.
Elevenex does not need it after that. Agents may still look there for files that old messages mention.
Archives for servers are cached beside it. The agents keep their own sign-ins and
histories in the user's home, as they do when they run in a terminal.

Builds stamp `dist/backend-release.json` with the source SHA and release tag.
Release CI supplies the matching server engine metadata for `dist/engines.json`.
The installer checks both the download and the unpacked executable. See
[developing for servers](REMOTE_DEVELOPMENT.md#developing-for-servers) for
the commands to build and test an engine for a specific platform.

### CI and releases

**Desktop CI** runs on pull requests and can be dispatched manually. It builds
the installers using the locked Node and pnpm toolchain on each native runner.
Linux x64 runs desktop and renderer lint and tests in parallel with packaging.
Each packaging job builds the engine, launches the packaged executable, waits for
Machine Home to render over `app://`, starts the packaged engine and checks its
revision, that it refuses callers without the key, and that it ends with the app.
CI installer artifacts use no release signing credentials and are available
from the workflow run.

**Build and release assets** runs for changes to build inputs on `main`,
`master`, and `feat/new-ui`. Use **Run workflow** to build a selected branch
on demand. Collaborators with write access can request a signed preview of a
same-repository PR using the `release-preview` label. Preview dispatch rejects
a PR head that changed after the label request.

Branch releases start builds directly from the triggering commit. PR previews
resolve and authorize the requested head before starting signed builds. Both
paths validate the full set of assets before publishing.

| Target | Installer |
| --- | --- |
| macOS ARM64 (Apple Silicon) | DMG and updater ZIP with the signed and notarized app |
| Linux x64 and ARM64 | AppImage and DEB for each architecture |
| Windows x64 | NSIS installer, signed when Windows certificate secrets are configured |

Each prerelease uses `runtime-<sha>` or `runtime-pr-<number>-<sha>` and includes
the `elevenex-new-desktop-*` installers, matching server engines, the browser
host, SHA-256 checksums and `manifest-new-desktop.json`. Every installer is
stamped with the exact tag and SHA of its matching engine.

### How it starts and ends

`src/backend/engine.ts` starts the program and writes one line of JSON to its
stdin: the data folder, a key made up for this start and where to listen. The
engine binds a free loopback port and answers with one line on stdout: its version
and that port. Nothing is polled, and no port is chosen in advance. stderr is the
log; its last part is shown when a start fails.

The open stdin is the lease. When it closes, because the app quits or dies, the
engine ends its agents and terminals and then itself. The app waits 8 seconds before
it kills an engine that does not. A data folder has one engine at a time: the next one
waits a few seconds for the lock of the last.

`src/backend/manager.ts` starts an engine that ended by itself again, at most three
times a minute. **Try again** and **Restart** reset that.

The engine answers nobody who does not know the key, on every platform: header
`X-Elevenex-Key`. Loopback alone is open to every program and account on the
computer. Only `/health` and `/api/info` are open, agents call `/api/mcp` with a token
of their own, and windows use tokens that the main process opens for them. The key
stays in the main process.

```ts
const unsubscribe = window.elevenex.onBackendChanged(status => {
  // Connect when status.phase === 'ready', or show status.message.
});
const status = await window.elevenex.backendStatus();
await window.elevenex.retryBackend();   // joins a start that is under way
await window.elevenex.restartBackend();
// On teardown:
unsubscribe();
```

Subscribe before reading the first status, so that a reload misses nothing. A
restart gets another port. Feature calls go through the scoped client below.

## Remote development backend

Saved SSH hosts, per-window local/remote selection, interactive challenges,
resumable runtime setup, application readiness, coordinated recovery and managed
loopback forwards are available through typed IPC. Machine Home integrates saved
hosts, connection setup, trust/sign-in challenges and recovery; forwarding controls
remain available for future feature integration.
See [remote development](REMOTE_DEVELOPMENT.md) for ownership, platform support,
configuration overrides, integration, remote-work lifetime and validation limits.

## Backend client

Read [the client architecture and extension workflow](../../docs/backend-client-architecture.md)
before adding backend-backed frontend features. Angular calls the typed HTTP client for
workspace, review, chat, info and event streams. The engine authorizes them by the
window's token.
Electron keeps the SSH forward, session renewal, window isolation and transport
credentials private. Existing native resources retain typed bridge methods.

`backendClientState()` and `onBackendClientChanged()` expose ordered per-window
snapshots with opaque scope IDs. A scope is valid only while the selected backend
generation is ready. Restart, reconnect, environment change and document reload
invalidate old reads; closing a window or quitting cancels its pending work.
`BackendClientService` in the renderer owns subscription cleanup, snapshot/event
ordering and a second stale-reply check. Future feature stores own domain data,
pagination and task/session selection, with their own stale-selection guards.

The guide covers incremental events, bounded caches and mutation outcomes.

`test/electron-smoke.cjs` runs the built app with a real engine in a temporary profile:
security settings, the bridge, scopes, several windows, a restart of the engine and
the end of both. Unset `ELECTRON_RUN_AS_NODE` and run it from `apps/desktop`:

```sh
ELEVENEX_DESKTOP_DEV_ENGINE=<elevenex-engine> node_modules/electron/dist/electron test/electron-smoke.cjs
```

`--browser` adds the suites of the task browser that need no engine.
`--phone` drives first use and cancellation in the native setup sheet, then
checks that opening Connect leaves browser access off. It exercises browser
pairing with simulated picker results, consent and a disposable,
certificate-pinned loopback client. It reports whether the bundled web workspace or
a fixture supplied the shell.
[`real-engine.mjs`](../../scripts/desktop-capture/scenarios/real-engine.mjs) goes further:
project, task, terminal, reload, editor and a killed engine.

## Agent UI captures

Use `pnpm desktop:capture` for native Electron screenshots, precise Angular state,
trusted input, layout/focus/accessibility inspection and animation filmstrips.
See [the capture guide](../../scripts/desktop-capture/README.md) for inline scenarios
and warm-server iteration. Capture the normal app without `--fixture`, or the
component preview with `--url http://127.0.0.1:4310`. The tool's explicit
`--fixture` mode only verifies automation:

```sh
pnpm desktop:capture scripts/desktop-capture/scenarios/check.mjs --fixture
```

## Add an IPC channel

After browser main/preload changes, run the native `test/electron-smoke.cjs` with
the installed Electron after building. `test/browser-remote-input-native.cjs` is
a separate native regression for streamed modifier keys through the actual browser
registration and sandboxed preload, with jittered isolated-host replies. Run them
sequentially and unset inherited `ELECTRON_RUN_AS_NODE`. Neither is a packaged-app
or external SSH/WAN test.

1. Add its argument tuple and serializable result to `InvokeContracts` in
   `packages/shared/src/index.ts` (or a payload to `EventContracts` for events).
2. Add a named method to `ElevenexBridge` and implement it in `preload.ts` using
   the typed `invoke`/`subscribe` wrappers. Event subscriptions return cleanup.
3. Register a main-process handler with `handle(channel, trusted, handler)`.
   Validate every input at runtime; TypeScript cannot validate a compromised
   renderer. Use `broadcast(channel, payload)` for typed main-to-renderer events.
4. Add a contract assertion in `apps/renderer/src/ipc-contract.spec.ts` and run
   `pnpm desktop:test`. This runs both `tsc` (including negative type cases) and
   Angular's default Vitest runner, plus Node tests for the preload and security.

## Design files and fonts

The authoritative tokens belong at
`docs/design-system/project/tokens.css`. Development and production builds copy
that file verbatim to `apps/renderer/src/design-system/tokens.css`; edit the
source, never the copy. Read the adjacent brand-book `README.md`, especially
Motion, before implementing the UI.

Instrument Sans and Geist Mono are bundled in `apps/renderer/public/fonts/`,
with licenses and pinned upstream references. No runtime font downloads are
needed. Theme will follow `prefers-color-scheme` and `data-theme` on `<html>`.
The renderer has no component library, `zone.js`, or `@angular/animations`.

## Checked toolchain

Registry stable tags checked on 2026-10-22: Angular/CLI/build **22.2.3**, CDK
**22.2.4**, Electron **45.0.0**, electron-builder **26.15.3**, ESLint **10.13.0**,
Angular ESLint **22.6.0**, Vitest **5.0.5**, jsdom **30.1.3**. TypeScript **6.0.3**
is the newest stable release in Angular 22's supported range (`>=6.0 <6.1`);
the registry's TypeScript 7 release is incompatible. The existing root pnpm
version is retained to preserve the existing workspace's toolchain.

Angular 22.2.3 bundles an encoder that imports `encodeRangeMappings`, but its
wide source-map dependency range can reuse the legacy app's older encoder.
The root override scopes `@jridgewell/sourcemap-codec` **1.6.0** to this compiler
version so it can load without changing the legacy Angular compiler.

## Waiting writing

The disconnected workspace retains loaded views and local writing. Main stores
validated, bounded chat/task/session outboxes in the private
`remote-settings.json.waiting-writing.json` sidecar beside its existing settings.
The original settings format remains readable by older desktop releases. Writes
use atomic private files and fsync, sharing the existing settings writer's
one-active/one-pending ownership. Every queued action's sending claim is saved
before dispatch; interrupted claims restore as unconfirmed and never replay.
SSH responses remain transient and are rejected by this storage boundary.

Version 2 of the sidecar saves each queue and its SSH configuration identity in
the same atomic snapshot. Both host-edit APIs clear writing when the destination
changes. If a crash leaves settings and writing from different destinations,
the writing remains available as unconfirmed and cannot dispatch automatically.
Version 1 journals are accepted; their unbound remote writing also requires
inspection, while local writing retains its waiting state.

The named `workspaceWaitingRead` and `workspaceWaitingSave` bridge operations use
the sending window's selected machine and a main-issued configuration identity,
so offline persistence needs no live backend scope. Backend dispatch still uses
its ordinary current-scope and resource validation. Task creation reconciliation
uses the additive, capability-gated `workspaceTaskRequest` read.

## Chat drafts

Unsent composer text is stored separately in the private
`remote-settings.json.chat-drafts.json` sidecar in desktop application data.
The named `sessionChatDraftRead` and `sessionChatDraftSave` methods target one
conversation in the sending window's saved slot and verified machine
configuration. The same store accepts a per-task draft during session creation
and moves it to the confirmed session atomically. It needs no backend
connection. Restoring text never submits it.

The first draft read or edit loads the sidecar. Concurrent accesses share that
load. Main batches edits for atomic writes and drains the last batch on quit. The
sidecar holds up to 512 drafts and 16 MiB across windows, with up to 256,000
UTF-16 code units per draft. An unavailable or full store surfaces retry
feedback in the composer. Attachments, mention chips and transcript windows
stay in memory.

## Task browser surfaces

Local task pages use main-authorized sandboxed Electron guests, with no preload
or Node privileges. Trusted Angular overlays compose above the stable guest DOM.
On a server, the engine starts a browser host for sandboxed Chromium. The desktop
receives JPEG or H.264 and sends typed input over the private connection. Pages never
receive the app bridge or credentials; app CSP stays unchanged.
See [the feature guide](../renderer/src/app/task-browser/README.md) for driver,
privacy, persistent task profile, network, resource and capability policies, and
[the host guide](../browser-host/README.md) for installation and transport.

Task browser site data survives conversation changes, task eviction and app
restarts in Chromium-owned task profiles. Navigation keeps pages visible while
loading. Run `node apps/desktop/test/browser-profile-native.cjs` from the repository
root after building to check cookies, localStorage, IndexedDB and cache storage
across two isolated Electron launches.
