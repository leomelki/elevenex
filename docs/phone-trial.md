# Try the phone workspace in a web browser locally

This trial covers the optional [browser pairing](phone-host.md) transport.
For the native iOS and Android apps, follow [Elevenex Connect](../apps/desktop/README.md#phone-access).
This trial uses neither an account nor a Connect device approval.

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

## What to check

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
