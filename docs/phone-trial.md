# Try the production phone workspace offline

Run either trial from the repository root. Both use a hidden Electron window,
a disposable Git repository and the Rust engine with Echo. For installation
on a device, follow [Elevenex Connect](../apps/desktop/README.md#phone-access).

## Connect through the mobile controller

Use the [desktop prerequisites](../apps/desktop/README.md#run), a graphical
session, Git, a working native Rust toolchain, cached locked Cargo crates
and the frozen pnpm workspace. Have the matching Electron binary installed
in the workspace before starting. The runner checks it directly because
loading the Electron package with a missing binary can trigger a download.
On Windows with Volta and the local gnullvm toolchain, prepare the workspace
offline with the following commands. Skip the install for a prepared checkout.

```powershell
$env:ELEVENEX_LLVM_MINGW = Join-Path $env:LOCALAPPDATA 'elevenex-toolchain/mingw/llvm-mingw-20261215-ucrt-x86_64'
$env:npm_config_offline = 'true'
pnpm install --offline --frozen-lockfile --config.node-version=24.16.0
if ($LASTEXITCODE) { throw 'Offline install failed' }
```

An offline pnpm install can leave Electron's lazy download pending. If
`apps/desktop/node_modules/electron/path.txt` is absent, use an existing
installation of the same locked Electron version for this OS and CPU. Copy
its `dist` directory and `path.txt` into that package directory before running
the trial. No installer or registry access is part of the command.

With the linker on PATH or the Windows toolchain variable above, run this
non-interactive command. It never prompts for a sign-in or opens the login URL.

```sh
node scripts/phone-connect-test.mjs
```

The runner invokes the same production entry as `pnpm phone:build` before
Cargo embeds the assets. It builds the browser host and bundles the desktop
test peer from source. It resolves the mobile library test and server API
test executables from `cargo test --locked --offline --no-run` output.
It selects the exact ignored tests `desktop::connect_phone_client` and
`tests::local_driver`. It requires the browser's final cleanup signal and
exactly one passing server test.
Builds and the trial have deadlines. A failure exits nonzero. Keep any run
logs under ignored `artifacts/` and never record the driver pipes.

The server test starts its own engine, repository, database, app fixture and
browser host in a temporary home. The desktop test uses private pipes to the
[mobile test driver](phone-connect.md#build-and-offline-checks) and the existing
Connect account and relay fixture. Only the driver selects `Relay::local`.
All listeners use disposable loopback ports. A per-run ticket confines the
test connection between the authenticated desktop peer and `remote::run`.
The engine key stays in Rust. Each launch uses a new in-memory Chromium
partition with no preload, persistent storage, proxy or permission grants.
The runner removes its disposable home on exit.

### Connect checks

- The fixture verifies the login challenge against the claim verifier.
  The test compares the exact system-browser URL and first device code,
  acknowledges private vault events in order, rejects the wrong second
  code and compares the real one with the desktop. Pending access shows
  only the local device. Confirmation alone, an unshared host and the
  wrong TLS identities must all fail before the real machine opens.
- Angular consumes the single-use launch through the Rust phone host.
  The original HTML, nonce, consumed proof, exact remote lease and traffic
  headers are checked for credential separation. Requests outside the
  document origin and matching WebSocket origin fail the trial. Missing
  proofs, replayed launches, cookies, missing CSRF headers, invalid write
  origins and direct grant access must be refused.
- The shared workspace checks below run through the encrypted bridge,
  including simultaneous Echo turns, SSE, a revision-bound diff, a real
  save and conflict, Git status, terminal input and output, the scripted
  app, blank browser tab and saved artefact. The WebSocket handshake must
  carry and echo the document proof. While Echo holds both replies open,
  the trial queries the global Threads service through the same lease and
  checks both running sessions against their task IDs. It counts outbound
  sends and file writes and checks the exact prompt list in Rust.
- The phone leaves a multiline edit to `src/main.rs` unsaved in the second
  checkout, then switches back to the first chat. After re-entry it opens
  the second task’s draft from Files, checks the exact editor text and
  confirms Discard draft. The host must return the original file bytes
  and revision before and after the discard.
- Back to Machines flushes drafts and triggers native interception. Re-entry
  requires a fresh launch, proof and scope for the same opaque machine.
  Both follow-ups and the selected place survive. Stale reads and writes
  return `409 stale-scope`. Workspace logout preserves enrollment. A third
  visit tests live account removal, vault erasure and refusal to reopen.
  Event streams and listeners must stop and the engine must report no
  remaining task terminal.

The trial simulates provider consent, directory and relay service, native
vault acknowledgments and local approval decisions. It uses real Viewer,
desktop TLS, controller, bridge, phone host and production Angular code.
It does not contact a provider or hosted service, start SSH, install an
app, exercise an OS vault or verify iOS and Android WebView behavior.

## Optional HTTPS browser pairing

This separate trial covers [browser pairing](phone-host.md) without a
Connect account or device approval.

From the repository root, use the [desktop prerequisites](../apps/desktop/README.md#run)
with a graphical session for Electron, Git, the locked pnpm workspace and a
Rust toolchain with the engine crates cached. The test uses a hidden window.
It needs no account, Android SDK, physical phone, trusted development CA or
network service.

On Windows with Volta, Node 24.16.0 and the local gnullvm toolchain, run

```powershell
$env:CARGO_BUILD_JOBS = '3'
$env:ELEVENEX_LLVM_MINGW = Join-Path $env:LOCALAPPDATA 'elevenex-toolchain/mingw/llvm-mingw-20261215-ucrt-x86_64'
$env:npm_config_offline = 'true'
pnpm install --frozen-lockfile --config.node-version=24.16.0 --prefer-offline
node scripts/phone-client-test.mjs
```

The offline install needs the locked packages and Electron binary in the
local cache. With dependencies installed and the native linker on PATH,
run the trial with one command.

```sh
node scripts/phone-client-test.mjs
```

The runner builds the desktop and production Angular phone assets, bundles the
browser host and compiles the Rust server API test offline. It runs only
`desktop::paired_phone_client` and fails if that test was skipped. The normal
build outputs remain available. The test uses an isolated home, Git config,
repository, engine database and Electron profile under a temporary directory.
It removes the directory on exit. Each invitation has a fresh loopback-only
HTTPS server and an in-memory Chromium partition pinned to that server's
certificate. The runner clears `ELECTRON_RUN_AS_NODE` before launching
Electron. No certificate is installed on the computer.

### Browser checks

- The real pairing form submits a single-use invitation. The fixture declines
  one request, then confirms a new one. The browser checks the production CSP,
  request origin, CSRF header and Secure HttpOnly cookie.
- From Desk, the phone starts a second task and sends its opening brief.
  The test uses the task and conversation IDs from the resulting route.
- Angular owns the lease. A task read, commit preview and WSS terminal viewer
  use that lease alongside the UI. A reload restores both drafts and retires
  the first lease. Only deliberate probes of the retired task and preview
  should return `409 stale-scope`.
- Two more explicit sends reach Echo in different task checkouts. The fixture holds
  both replies mid-stream until the UI observes them. Follow-up drafts stay
  local. The UI follows Echo's change to the revision-bound diff and file.
- In the tracked source file the trial saves an edit, switches screens and
  restores a second, unsaved draft. A separate write through the gateway
  simulates another editor. The phone compares both versions. Keeping the
  draft leaves the other writer's bytes on disk until the next explicit Save.
  The trial also checks the Git branch.
- The terminal receives a typed command through touch controls. The trial
  checks the input receipt and the command's actual result in output history.
  Tools also opens the exact scripted app output, blank browser tab and
  saved document. The test creates the shell and blank tab through the
  authenticated gateway.
- Plan for later in a second project restores the unfinished brief. Returning
  to the original thread recovers its draft without another agent send.
  Confirmed disconnection clears drafts and the cookie, closes event streams,
  stops the listener and releases the phone's shell.

A successful command ends with one passing Rust test. For a failing check,
use its screen, operation or HTTP status to locate the boundary. Keep
invitation codes, cookies and engine keys out of logs. A second successful
`POST /phone/open` invalidates the first scope. When adding a browser probe,
wait for the Angular pairing form and reuse the scope observed on workspace
requests. Do not race the document's own bootstrap with another open.

The [host trial](phone-host.md#disposable-trial) separately exercises the
remote bridge and lower-level operations. This trial uses the release web
entry in Electron with simulated host decisions. It does not launch a
packaged desktop installer, test the native menu or verify iOS or Android
WebViews, device trust, gestures or deployment.
