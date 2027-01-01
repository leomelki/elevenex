# Private Connect workspace host

`phone-host` serves one already approved account and machine to one embedded
WebView. Native code owns authorization, the Connect transport, the WebView
and the return to Machines. There is no enrollment, tunnel listener, external
destination argument or JavaScript bridge. The [desktop HTTPS host](../../../../docs/phone-host.md)
keeps its separate opt-in and pairing flow.

## Controller integration

Run on a Tokio runtime with I/O and timers enabled. Supply a fresh stream on
each call, pinned to **the same authorized engine generation**. The closure
takes no arguments and returns a sendable future with `std::io::Result<S>`
where `S: AsyncRead + AsyncWrite + Unpin + Send + 'static`. The bridge has
already authenticated the engine connection. The first bytes on it will be
HTTP/1.1. Dropping either an opening future or a stream must release its work.

```rust
use phone_host::{PhoneHost, Workspace, LAUNCH_HEADER, USER_AGENT_SUFFIX};
use tokio_util::sync::CancellationToken;

// In the controller, after approval. Keep the token and host with the view.
let authority = CancellationToken::new();
let workspace = Workspace {
    account_id, machine_id, name, backend_sha, data_dir,
};
let (host, launch) = PhoneHost::start(workspace, authority.clone(), move || {
    let viewer = viewer.clone();
    async move { viewer.open_engine_stream().await }
}).await?;
// Append USER_AGENT_SUFFIX, then load launch.url with
// [(LAUNCH_HEADER, launch.header_value)] on the first GET only.
// Race host.ended() with the native view and transport lifecycle.
host.ended().await;
host.close().await;
```

The example's `viewer` stands for the native controller's transport adapter.
Use durable trusted IDs, a display name of up to 256 UTF-16 units, the ready
engine's 40-character lowercase commit SHA and an existing absolute private
application data directory. The account and machine jointly determine an
opaque SHA-256 identifier for the lease and local storage. Do not reuse the
directory for other purposes or expose it to WebView file access.

- Use an isolated WebView with user-agent tokens `ElevenexPhone/1 ElevenexConnect/1`.
  Load the exact `http://127.0.0.1:<ephemeral port>/phone/` once, with
  `X-Elevenex-Launch`. Never log the launch value, document proof, headers or URLs.
  Keep navigation confined to the initial document. Intercept the exact
  same-origin top-level GET to `/phone/machines`, close this workspace and
  show native Machines. The listener refuses that path if interception fails.
  Create a fresh host and launch for a new document.
- On loss of authorization, transport replacement, sign-out or view dismissal,
  immediately cancel `authority` or call `host.stop()`. Await `host.close()`
  before disposing of the runtime. Dropping the handle signals stop without
  waiting. `host.ended()` also resolves on workspace logout. The parent token
  remains under native control. Never reconnect for cleanup or reuse a new
  machine's stream for an old host.
- The host stops accepting requests and drops connections, viewers and queued
  work. An outstanding grant exchange has up to one second to return a late
  credential for revocation. Grant and terminal-owner DELETEs are best effort
  with five-second deadlines. If transport has gone away, engine credentials
  expire server-side and terminal cleanup may be unconfirmed. Reconcile
  interrupted mutations against durable state before acting again.

## WebView and engine contract

The document has a fresh CSP nonce and a distinct 256-bit lowercase hex
`<meta name="elevenex-connect" content="…">` proof. Angular must remove the
meta element immediately and keep the proof only in memory. Pin every API
URL to the exact launch origin, including its loopback port. Omit credentials,
reject redirects and send `X-Elevenex-Document` and `X-Elevenex-Phone: 1`.
Use an empty referrer and `strict-origin` referrer policy. Reads use Fetch
mode `same-origin`. Writes, including bodyless DELETEs, use `cors` on that
same pinned URL so WebKit supplies the exact `Origin` without a `Referer`.
The listener rejects missing or null origins on writes and WebSocket upgrades,
and mismatched origins on every request. It grants no cross-origin access.
WebSockets use the same host and port over `ws:` with
`elevenex.<proof>` as their only subprotocol. The host echoes that protocol
only to the WebView. Cookies, pairing and forwarded credentials are disabled.

| Operation | Result |
| --- | --- |
| POST `/phone/open` with `{}` | Remote PhoneLease with name, machineId and scope containing id, backendSha and remote environment with opaque hostId |
| POST `/phone/{scope}/close` with `{}` | 204, cancels this scope only |
| POST `/phone/logout` with `{}` | 204, ends this workspace and listener |
| GET `/phone/device` | A snapshot, initially `{"revision":0,"values":{}}` |
| POST `/phone/device` | Send the current revision and complete string map. Returns `{"revision":newRevision}` or 409 on conflict |

Keep drafts and navigation in the device map, outside Web Storage. Coalesce
edits before sending. The host coalesces overlapping reads, checks revisions
under a file lock, then syncs and atomically replaces a private file (0600 on
Unix). It accepts up to 3 MiB of UTF-8 JSON, 128 keys and 1024 UTF-16 units
per key. Re-read on conflict. Storage inherits platform sandbox protection.

`routes.rs` limits `/phone/{scope}/api/…` to the desktop phone route table.
The additional read-only `GET /api/desktop-workspace/threads` accepts
`view`, `query`, `limit` and `cursor` once each. Valid views are `all`,
`running`, `attention`, `unread` and `archived`.
Portable requests use `/api/client/v1/…`, `app://elevenex` and the private
workspace grant. The engine validates domain payloads. Scope replacement
retires the prior grant and work. Grants renew four minutes ahead with one
overlapping credential. Failed renewal retires the scope. SSE forwards a
validated Last-Event-ID and streams with per-frame limits. Reopen after
`409 stale-scope`. After lease replacement, rebind the saved conversation
to the authenticated workspace and read its lead ownership even when the
workspace stream is quiet. Send stays disabled until ownership, the live
chat and all other sending conditions are confirmed. Reconnecting never
submits a draft or repeats a command.

File, artefact, terminal, browser and app adapters validate their own inputs
and project native replies. HTML stays JSON data. Browser state exposes only
fields used by the phone viewer. With native exports enabled, the lease
advertises `phoneExports: 1`. [Save to Files](../../../../docs/phone-connect.md#save-a-pinned-result-to-files)
uses pinned report reads or a live viewer’s reviewed download. The Rust
adapter keeps the upstream read token and all download bytes private, revokes
the selection on viewer loss and requires the same native confirmation for
both sources. No terminal service forwarding, browser jobs, authenticator,
generic transfer or link grants are exposed. A random terminal
owner lives across scope changes and is retired when the workspace closes.
There is no local desktop browser process to retire. The engine owns its app
and browser processes.

## Disposable trial

From the repository root with the locked pnpm workspace installed, run

```sh
pnpm phone:build
cd apps/engine
cargo test --locked --offline -p phone-host
cargo clippy --locked --offline -p phone-host --all-targets -- -D warnings
cargo fmt -p phone-host -- --check
cargo build --locked --offline --release -p phone-host
```

On Windows gnullvm put Cargo and the local llvm-mingw `bin` on PATH first.
The tests drive loopback HTTP and WebSockets against an injected duplex
engine with disposable state. They need no account, live server or native
shell. A debug unit test can use an inert document if assets are absent.
A normal host cannot start without the compiled bundle. Release compilation
requires the production phone entry, nonce marker, hashed code, styles,
manifest, font and generated icons from `apps/desktop/phone`. Build before
packaging. There is no runtime asset directory or development URL override.

These checks do not exercise Angular's Connect bootstrap, native navigation
interception, platform WebView policies, real Connect transport or device
installation. Verify those in the owning controller and renderer integration.
