# Elevenex desktop

Use `pnpm desktop:dev` from the repository root to develop the desktop app.

The normal route now starts on machine Home and supports local, SSH and
[Elevenex Connect](src/connect/README.md) machines. Signing in keeps this computer private.
Choose **Machines → Account → Add this computer** and confirm remote shell access
to share it with approved devices. No SSH login or inbound port is required. See the [Linux enrollment
guide](../../scripts/connect-linux/README.md) for unattended servers. First-run completion is stored atomically in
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
Apps presents task-owned graphical programs and Android emulators through a scoped interactive stream. See [task app launch, viewing and host setup](../../docs/task-apps.md).
Artefacts collects agent-published snapshots, charts and documents in a task-owned viewer with revision links and chat references. See [publishing and viewing artefacts](../../docs/task-artefacts.md).
Code provides a genuine task-confined web workbench; Terminal supplies real task-owned user shells and project scripts. See [Code architecture, distribution and recovery](../renderer/src/app/code/README.md), [terminal ownership and recovery](../renderer/src/app/task-terminal/README.md), [chat ownership](../renderer/src/app/session-chat/README.md)
and the [workspace guide](../renderer/src/app/workspace/README.md).
The app uses the backend's `desktop-workspace` routes. A versioned capability
probe identifies engines that lack workspace support. The backend applies the
metadata migration automatically.

Published desktop engines keep FFmpeg and the offline dictation runtime in
separate release assets. The engine starts preparing FFmpeg in the background
and fetches ONNX Runtime when a local Whisper model first needs to load. Each
machine keeps verified components in its engine data directory and reuses them
across upgrades with matching executable files and runtime packages. Archive
metadata, documentation, and engine-side Whisper adapter changes do not
trigger a component reinstall. Existing Whisper model
weights are stored separately and survive these upgrades.

FFmpeg and ONNX Runtime use exact dependency pins. Change a pin for an
applicable security fix, a supported-platform requirement, or a demonstrated
improvement to video or offline dictation. Test the affected feature on the
release targets before changing the pin. The installer can adopt matching
binaries from a previous combined engine on the same machine.

For SSH hosts, the engine downloads components on the host. For hosts without
GitHub access, see [offline component setup](REMOTE_DEVELOPMENT.md#offline-component-setup).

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
pnpm desktop:dev --linux
pnpm desktop:dev:shared --linux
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
pnpm dev:shared --linux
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

`pnpm desktop:dev:shared --linux` builds and launches the development app once.
Restart the command to pick up source edits. It uses the same fixed SSH workspace
ID on every computer. Use `--workspace <32-character-id>` to open an existing
development workspace on the same SSH account. The shared mode saves machine
settings and drafts separately for each workspace ID, so add the server in this
mode the first time you use it. Use the same source and Linux target on both
computers to connect to the same engine revision.

`desktop:dev` also compiles and bundles the checkout's backend before opening
Electron. The local machine runs that bundle with the launcher's Node executable
and skips the GitHub release download. The development runtime is assembled under
`apps/desktop/.stage/development-backend/`, with links to the workspace's installed
dependencies, migrations and assets. Mutable data remains under
`~/.elevenex/desktop-dev/data/` (see [data locations](#data-locations)). Install dependencies for the Node version used to
launch development (including the `better-sqlite3` and `node-pty` native modules).
The launcher also attempts to assemble a standalone SSH archive with bundled
Node and validated native dependencies. In development, a matching server receives
that custom build over SSH, without trying GitHub. By default this archive matches
the client's OS and architecture. Failed default archive assembly leaves local
development available and reports the reason in the terminal.

To develop against a **Linux ARM64** server, start Docker with Buildx support.
On Windows, use Docker Desktop in Linux container mode. On macOS, use Docker
Desktop or OrbStack. Then run:

```sh
pnpm desktop:dev --linux
```

Electron, Angular HMR and the local backend still run on the host. The launcher
bundles your current backend code (including uncommitted edits), then uses Docker
to install the lockfile's Linux dependencies, bundle portable Node and validate
the runtime.
Docker caches the dependency/build layers between launches. Only manifests and
runtime inputs enter the isolated build context. The launcher normalizes the
staged lockfile and Linux shell scripts for Windows checkouts with CRLF line
endings. The explicit Linux build must succeed before Electron opens.
The first build requires internet access and can take several minutes. The builder
uses the [official Node image on ECR Public](https://gallery.ecr.aws/docker/library/node)
for portable Node 24.22.3, the repository's pinned pnpm, and the
[manylinux 2.28 build environment](https://github.com/pypa/manylinux#manylinux_2_28-almalinux-8-based)
for native dependencies. The server runtime does not inherit the launcher's Node
major or the build host's newer libc requirements.

Add/select your Linux server through the normal SSH machine flow. It receives
the development archive automatically; no manual server build or release upload
is needed. `--linux --arm64` is equivalent; use `--linux --x64` for a Linux x64
server. These flags select the SSH runtime, not the desktop app's platform.
The core server runtime targets glibc 2.28 and libstdc++ 6.0.25 or newer on Linux
x64/ARM64, including Ubuntu 20.04. Alpine/musl needs a separate runtime and is
not supported by these archives. Native SQLite and PTY modules are compiled
inside the compatibility environment. An ELF audit rejects newer GLIBC,
GLIBCXX or CXXABI requirements anywhere in the final runtime, and a complete
backend startup check verifies the exact revision before publication. Optional
browser capabilities retain their browser distribution's OS requirements.
No compiler, Node installation or libc upgrade is required on the SSH server.

On a Linux target with Docker access, run the native archive regression after
`pnpm backend:bundle`:

```sh
ELEVENEX_TEST_LINUX_RUNTIME=1 node --test scripts/desktop-backend-linux.test.mjs
```

It builds the actual archive, then uses bundled Node to query SQLite and open a
PTY on the host. Run it on glibc 2.28 when checking the oldest supported target;
the ordinary test suite skips this Docker integration test.

Development revisions include dirty/untracked backend sources. Remote development
data is isolated per checkout under `~/.elevenex/desktop-remote-dev/<checkout-id>/`.
Explicitly opening or retrying a server prepares an authenticated handoff. The
desktop checks active Elevenex connections and waits for the engine to become
idle. **Force update** can interrupt connected users, agents and terminals. Before
the handoff, the old engine stops its task apps; if one does not stop, it keeps
running that engine and the connection reports the failure.
Background recovery never requests a handoff. Daemons predating authenticated
handoff need the one-time migration in the remote guide.
Restart `pnpm desktop:dev` after backend edits to rebuild the bundle. Renderer
HMR and main/preload restarts continue to work during the run.

SSH backends keep application APIs on their private Unix socket and give agent
MCP clients a separate, authenticated loopback endpoint. Each backend publishes
its own address to its agent providers; it does not rely on a server at port
11111. This listener exposes only MCP, including the task-scoped browser tools.

If the engine fails to start, open the machine card's **… → View error details…**
to read and select the diagnostic output. Startup failures include bounded tails
from stderr and stdout. A missing `better-sqlite3` binding requires rebuilding
the checkout's native dependencies with `pnpm --dir apps/backend rebuild better-sqlite3 node-pty`
under the same Node version used to launch development.

The launcher supplies `ELEVENEX_DESKTOP_DEV_BACKEND` and
`ELEVENEX_DESKTOP_DEV_NODE` only to its Electron child. Packaged applications
ignore both settings and continue to install the bundled release revision.
`desktop:preview` remains the separate component gallery with preview fixtures.

`package` builds for the host platform by default. Explicit platform flags
select macOS DMG/ZIP, Windows NSIS or Linux AppImage/DEB. Artifacts go to
`apps/desktop/release/`. Build and test each platform on its own OS; macOS
packaging needs macOS, and cross-platform installers can need additional host
tools. The release workflow supplies the signing credentials on the native runners.

We use **electron-builder** because its configuration covers all three
requested installer formats and the repository already uses it.

Desktop and runtime builds can use local GitHub Actions runner pools on trusted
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
| `apps/desktop/src/backend` | Release downloads, installation, process supervision and lifecycle IPC |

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

## Local backend

Selecting the local machine starts one application-owned backend shared by all
windows. Home and SSH-only use can run without starting the local engine. The
renderer can open while installation proceeds. Closing a window does not stop
an engine that has started while the application is alive.

The renderer combines document visibility with Electron's native window state.
Minimized and hidden windows pause workspace status reads, page layout
heartbeats and live status motion. Restoring a window refreshes its visible
workspace. The shared engine continues running agents and terminals.

### Data locations

Packaged and unpackaged builds never share mutable state, so a branch build
cannot save settings or migrate a database that an installed release cannot
read. Both are separate from the legacy app's `Elevenex` profile and
`~/.elevenex/elevenex.db`. `src/profile.ts` owns this choice.

| Build | Electron profile (settings, machines, window state, caches) | Backend root |
| --- | --- | --- |
| Packaged | `<appData>/Elevenex Desktop/` | `~/.elevenex/desktop/` |
| Unpackaged (`desktop:dev`, local launches) | `<appData>/Elevenex Desktop Development/` | `~/.elevenex/desktop-dev/` |

`<appData>` is Electron's application-data directory, for example
`~/Library/Application Support` on macOS. An explicit `--user-data-dir` replaces
the profile directory, and test launchers redirect `appData` to stay isolated.
An unpackaged desktop launched inside a task app run uses that run's profile
and its `runtime/` directory for local backend data and remote archive caches.

Development and release builds can run side by side. Each build selects its
native application name and Electron profile before taking the instance lock
and starting services. A duplicate launch for the same profile focuses the
running window. Windows also shows the builds as separate taskbar apps.
Remote runtimes use `desktop-remote/` for releases and
`desktop-remote-dev/<id>/` for development on the server.

The backend root contains:

- `runtimes/<release-tag>-<platform>-<architecture>/`: installed backend and its
  bundled Node executable, plus a completed installation marker.
- `data/elevenex.db`: the new desktop's database, separate from the legacy
  `~/.elevenex/elevenex.db`. Updates replace executable code, never this data.
  App-owned agent workspace, crash logs and model caches also live under `data/`
  through `ELEVENEX_DATA_ROOT`.
  External tools' own authentication/session directories remain in the user's
  home, as they do when those tools run from a terminal.
- `data/artefacts/<projectId>/<repoId>/<taskId>/`: agent-authored artefact
  source files outside the checkout. Published versions are stored in the database.

Build/dev/test compilation stamps `dist/backend-release.json` with the full
source SHA and `runtime-<sha>` tag. For an unreleased checkout, explicitly select
an already published revision when building a release-backed app:

```sh
ELEVENEX_BACKEND_VERSION=<full-40-character-sha> pnpm desktop:build
```

Release CI can set `ELEVENEX_RELEASE_TAG=runtime-pr-<number>-<sha>` for preview
assets. The tag must match the backend SHA. These are **build-time** inputs;
packaged apps always use their bundled metadata. The app's semver does not need
to change to select a new backend. Repackaging an unchanged backend reuses its
cache. Releases must publish the new
`elevenex-backend-{macos,linux,windows}-{arm64,x64}.tar.gz` asset for each shipped
target, alongside its `.sha256` file, under
`https://github.com/leomelki/elevenex/releases/download/<tag>/`.
The archive must contain `backend/main.cjs` and `backend/node/bin/node`
(`backend/node/node.exe` on Windows). There is no Electron-as-Node fallback;
native dependencies must match the bundled Node, as in the existing release
pipeline. The legacy `elevenex-runtime-*` assets usually omit Node and contain
native modules rebuilt for the old Electron ABI; they cannot run under this app.

`pnpm desktop:backend` bundles the backend and produces the new host-platform
archive and checksum in `dist-runtime/`. It reuses the curated assembly/pruning
scripts with `ELEVENEX_EMBED_LOCAL_NODE=1` and an isolated staging directory under
`apps/desktop/.stage/`.
Use an official portable Node distribution (as provided by CI's setup-node),
with dependencies installed for that same Node ABI. A Homebrew Node executable
may depend on libraries outside its directory and fail the relocation smoke test.
Release CI builds these archives alongside the SSH runtime assets and verifies
their checksums before publication.

### CI and releases

**Desktop CI** runs on pull requests and can be dispatched manually. It builds
the installers using the locked Node and pnpm toolchain on each native runner.
Linux x64 runs desktop and renderer lint and tests in parallel with packaging.
Each packaging job verifies the bundled backend release metadata, launches
the packaged executable, waits for Machine Home to render over `app://`,
and checks that preload IPC reports the local backend is idle on first launch.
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
the `elevenex-new-desktop-*` installers, matching standalone Node backends, SSH
runtime assets, their SHA-256 checksums, and `manifest-new-desktop.json`. Every
installer is stamped with the exact tag and SHA of its matching backend.
Publication requires the full installer and runtime set.

An installation streams into a private staging directory, enforces download and
expanded-size limits, verifies the release's SHA-256 checksum, and extracts only
regular files/directories with confined paths. PAX and GNU long names are
supported; links, devices and sparse files are rejected. The release pipeline
already dereferences dependency trees. macOS AppleDouble metadata is ignored;
executable permissions are retained without running installer shell commands,
removing quarantine attributes or rewriting publisher signatures. HTTPS and
every redirect are restricted to GitHub's release hosts. Checksums detect
corruption; the publisher and its HTTPS release hosting remain the trust root.

Only after validation is the staged directory renamed into its versioned cache.
A matching completed cache works offline; a missing entry point/executable is
repaired. Failed updates leave previous versions available and report a retryable
failure instead of silently running an incompatible revision. Interrupted staging
directories and older version caches can be removed while the app is closed;
they contain no user data. Previous caches are retained to support app downgrades.

The backend binds to a dynamically allocated loopback port. Startup checks
`/api/info` for the exact expected SHA, with a timeout and cancellation; known
port races and transient Windows executable locks get bounded retries. Its
environment forces loopback/local mode and removes inherited Electron, Node
injection and Elevenex override settings. Process output is drained with a
bounded diagnostic stderr tail. No repository scan or git history reload is
part of this lifecycle.

A small supervisor runs under the bundled Node and treats its IPC connection to
Electron as a lease. Quitting or a parent crash terminates the owned process tree,
with graceful termination followed by a forced stop. No stale PID file can kill
an unrelated process. Backend exit code 75 requests a restart; unexpected exits
also restart with backoff, limited to three restarts per minute. Retry/restart
resets this budget. The supervisor and its process-tree helper are unpacked from
ASAR because plain Node cannot read Electron archives.

The local-engine lifecycle boundary used by machine Home is:

```ts
const unsubscribe = window.elevenex.onBackendChanged(status => {
  // Show download progress/errors or connect when status.phase === 'ready'.
});
const status = await window.elevenex.backendStatus();
await window.elevenex.retryBackend();   // coalesces with an in-flight startup
await window.elevenex.restartBackend();
// On teardown:
unsubscribe();
```

Subscribe before reading the initial snapshot so a reload cannot miss a phase
change. Only `ready` snapshots carry the current HTTP origin; a restart may
allocate a different port. Feature calls use the scoped main-process client
described below. The bridge exposes no download URLs, filesystem paths, shell
commands or environment inputs. All backend operations reject extra arguments
and use the same trusted-main-frame validation as the other IPC operations.

`pnpm desktop:test` covers installation/cache/update failures, unsafe archives,
cancelled requests, lifecycle coalescing, runtime revision checks, real child
process startup/shutdown, restart codes, crash cleanup, IPC validation and event
cleanup. The native Electron smoke uses an isolated backend fixture for its IPC
checks; it does not establish a live release download or packaged-app launch.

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
workspace, review, chat, info and chat SSE. Nest authorizes session requests.
Electron keeps the SSH forward, session renewal, window isolation and transport
credentials private. Existing native resources retain typed bridge methods.

`backendClientState()` and `onBackendClientChanged()` expose ordered per-window
snapshots with opaque scope IDs. A scope is valid only while the selected backend
generation is ready. Restart, reconnect, environment change and document reload
invalidate old reads; closing a window or quitting cancels its pending work.
`BackendClientService` in the renderer owns subscription cleanup, snapshot/event
ordering and a second stale-reply check. Future feature stores own domain data,
pagination and task/session selection, with their own stale-selection guards.

The guide covers incremental events, bounded caches, mutation outcomes and
the compatibility policy for supported desktop releases, remote runtimes and
API/MCP consumers.

To trace conversation requests, launch with `NODE_DEBUG=elevenex-chat pnpm desktop:dev`.
Electron writes one dispatch and outcome line per HTTP request to stderr,
including for an SSH backend. The logs show pagination, response size and timing
using allowlisted metadata only.

For focused native HTTP verification after building, launch the installed Electron
with `test/electron-smoke.cjs --backend-http` from `apps/desktop` and unset
`ELECTRON_RUN_AS_NODE`. This exercises the production shell, workspace, review,
request measurements, scope rotation and cross-window isolation. Omit the flag
to include the separate interactive browser suites and browser restoration.
Use `--legacy-backend` to exercise the older-engine compatibility path.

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
Remote task backends own sandboxed Chromium and provide bounded JPEG display and
typed human input over their managed private IPC/SSH transport. Pages never
receive the app bridge or credentials; app CSP stays unchanged.
See [the feature guide](../renderer/src/app/task-browser/README.md) for driver,
privacy, persistent task profile, network, resource and capability policies, and
[the host guide](../backend/src/desktop-browser/README.md) for installation/transport.

Task browser site data survives conversation changes, task eviction and app
restarts in Chromium-owned task profiles. Navigation keeps pages visible while
loading. Run `node apps/desktop/test/browser-profile-native.cjs` from the repository
root after building to check cookies, localStorage, IndexedDB and cache storage
across two isolated Electron launches.
