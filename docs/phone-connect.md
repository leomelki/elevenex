# Connect on a phone

The [mobile crate](../apps/engine/crates/mobile) owns one access-only Connect viewer per native handle. The phone chooses an approved desktop or server. It never registers as a host, accepts operators, starts SSH, or connects to an address chosen by JavaScript. Production creates `Relay::new()` exclusively. Only the Rust test binary selects a loopback fixture.

## Native contract

```c
#include <stdint.h>
uint64_t ex_mobile_create(const char *profile_dir, const char *saved_json);
int32_t ex_mobile_send(uint64_t handle, const char *command_json);
char *ex_mobile_next(uint64_t handle, uint32_t timeout_ms);
void ex_mobile_free(char *event_json);
void ex_mobile_close(uint64_t handle);
```

- Pass borrowed NUL-terminated UTF-8. Create the absolute, private, no-backup directory before calling create. Supply null for an absent vault item. An unreadable vault is an error. Never replace a failed read with null. A bad saved value or profile returns handle 0.
- Use one serial reader and vault writer per profile. Finish close before reading that vault for a replacement handle. Create, next and close belong off the UI thread. Send may run concurrently. A result of 1 means queued, 0 means refused. Never retry a mutation automatically.
- Next waits for one event or returns null on timeout or close. Free each returned string exactly once, unmodified, even if the handle has since closed. Close is idempotent and wakes a blocked reader. It stops this runtime and preserves enrollment. Use sign-out and process the erase before closing to remove enrollment.
- Commands and profile paths are limited to 4096 bytes each. The opaque saved value is limited to 256 KiB. A handle buffers 32 commands and at most 96 events. A slow reader receives the latest state. A closed workspace invalidates any queued launch. Backpressure refuses new work before the event limit.

Commands are JSON objects discriminated by `type`. For example, send `{"type":"refresh"}` when returning to the foreground.

| Command | Other fields |
| --- | --- |
| `sign-in` | `provider` is `github` or `google`, `name` is the phone label. Android supplies `"waitForBrowser":true`. Omitting it or supplying false keeps automatic polling. |
| `login-visible` | Exact browser comparison `code` from the current `signing-in` snapshot and boolean `visible`. Only for a login with `waitForBrowser` enabled. |
| `confirm` | `code` from the pending comparison |
| `approve`, `revoke` | Reviewed device `id` and matching `code` |
| `open` | Verified machine `id`. Optional boolean `exports` defaults to false. Enable only if native Files confirmation and picker handling are installed. |
| `stored` | Integer `id` from the store event and boolean `ok` |
| `disconnect`, `sign-out`, `refresh` | None |

| Event | Native handling |
| --- | --- |
| `state` | Replace the snapshot. `phase` is `signed-out`, `signing-in`, `pending`, `online` or `offline`. Optional fields are `account`, `confirmed`, `code`, `error` and `loginIssue`. Each entry in `devices` has `id`, `name`, `code`, `host` (server, desktop or null), `local`, `pending` and `online`. |
| `browser` | Offer the exact `url` in the system browser after a tap on the page displaying the first code. The only accepted address is `https://connect.elevenex.app/auth/start/` followed by 43 base64url characters. |
| `store` | Atomically replace the native vault item with opaque string `value`, or delete it on explicit null. Send `stored` with that `id` and the durable result. Never forward the event to UI or WebView. |
| `workspace` | Use `id`, `name`, `port` and a single-use 64-character lowercase hex `launch` for the requested machine only. |
| `closed` | Dismiss the opening or active view for `id`. Optional `error` indicates failure. A new open is required to reconnect. |

## Browser return and sign-in failures

For Android, send `{"type":"sign-in","provider":"google","name":"Phone","waitForBrowser":true}`. Keep the first comparison code in memory for this attempt. After successfully launching the browser, send `{"type":"login-visible","code":"<exact current browser comparison code>","visible":true}` on unlocked foreground return. Do this automatically. Offer **Check sign-in** only to recover a missed return while unlocked and foregrounded after a successful launch. While still signing in, send the same command with `false` on leaving the foreground. Forget the handoff on cancellation, completion or handle replacement. The controller ignores stale codes and signals outside that opted-in attempt.

The first true allows claim polling. Hiding pauses new polls, including retries of connection setup. It leaves a dispatched claim running. Only a complete, explicit pending reply allows another claim, with at least 1.8 seconds between polls. Refresh, repeated visibility changes and browser delays neither restart the ten-minute challenge nor authorize a device. Sign-out cancels the attempt. A lost claim reply leaves the result unknown. Start a fresh login and check for a leftover registration on a trusted device.

The opted-in path allows one more connection attempt after 500 ms **before** sending login or claim. The first authenticated device list allows 30 seconds for the reply and one more GET after a transport interruption. HTTP refusals, malformed lists, account mismatches and invalid proofs fail closed. Verification failure after a successful claim triggers best-effort self-removal. No visibility data goes to the service. The ordinary desktop, Linux and phone clients use the same verifier challenge, single-use claim and authenticated directory. iOS and earlier clients can continue omitting both new inputs.

On failed sign-in, a `signed-out` snapshot can include `loginIssue` alongside a safe `error`. Display local recovery text. For an absent or unknown issue with an error, use a generic failure message. Never display server responses, tickets, credentials or comparison codes in errors.

| `loginIssue` | Recovery |
| --- | --- |
| `start` | Check connectivity and start sign-in again. |
| `expired` | Start a new browser session from the app. |
| `claim-network` | Reconnect and begin a fresh sign-in. |
| `claim-refused` | Restart with the intended provider and account. |
| `claim-format` | Check for an app update before retrying. |
| `directory-network` | Reconnect and sign in again to load devices. |
| `directory-refused` | Check account access on a trusted device. |
| `directory-invalid` | Stop and verify membership on a trusted device. |
| `storage` | Resolve secure storage problems and restart the app. |
| `limited` | Wait before signing in again. |

## Authorization and lifetime

Each login uses a fresh identity. Compare the first code in the browser. Sign-out cancels an unfinished login. For a subsequent device, compare the second code on an approved device and this phone. A read-only refresh can overlap local confirmation of the current pending code. Both durable local confirmation and a verified upstream grant are required for access. The account root is already confirmed. Review the current account, ID and comparison before signing a management action. The viewer verifies the signed directory, pins the root, and retains local revocations even across directory rollback.

The vault contains the result of `Viewer::save`. A claim, confirmation or revocation must be acknowledged before using the update. A missing acknowledgment times out after 30 seconds. On failure the controller disables access and requests an erase. A failed erase is terminal for this handle. Surface storage errors and resolve them before restarting. Remote self-removal is best effort. If interrupted or offline, check removal from another approved device.

Restore starts offline with no cached authority. A live authenticated watch and a fresh directory are required to dial. Invalidations coalesce over 150 ms. Loss of the watch, a 60-second ping gap or a directory failure cancels links and clears the directory. Reconnect backs off from 500 ms to 30 seconds. An unauthorized response retires enrollment. Disconnect leaves committed drafts under the private enrollment directory. Sign-out and local enrollment revocation drain the host and remove only that directory.

Each open authenticates the selected peer, follows its encrypted bridge to readiness and gives [phone-host](../apps/engine/crates/phone-host/README.md) an opener bound to that link and engine version. Changing or losing the selected host retires the view. Grant cleanup uses the same link and is best effort if transport ends.

Append `ElevenexPhone/1 ElevenexConnect/1` to the user agent. Make one native GET to `http://127.0.0.1:<port>/phone/` with `X-Elevenex-Launch: <launch>`. Disable redirects and proxies. Confine the WebView to that exact origin, retain the document CSP, and intercept a same-origin top-level GET to `/phone/machines` to disconnect and return to native Machines. Reload requires a new open. Keep the document proof in memory as specified by phone-host. Never put vault data, Connect credentials, launch values or proofs in logs, URLs, debug output or a JavaScript bridge.

### Phone requests

The renderer pins each fetch to the current document origin and a named phone route. Connect also requires the exact validated loopback launch origin, including its port. It sends the document proof and omits cookies. The HTTPS browser uses same-origin cookies. Both reject redirects.

Reads and event streams use Fetch mode `same-origin`. WebKit 26.5 can send a null Origin for writes in that mode when the referrer is empty. For writes only, including lease renewal and keepalive close, use mode `cors` with `referrer: ''` and `referrerPolicy: 'strict-origin'` on the pinned same-origin URL. This preserves the browser's exact Origin without sending a Referer. Both hosts still require that Origin and grant no cross-origin access. Never replay a write after renewing a stale lease.

### Save a pinned result to Files

Only the private Connect host supports this opt-in. The native client sends `{"type":"open","id":"<machine id>","exports":true}` for this workspace. The ordinary launch, grant and document proof stay unchanged. When the native reader is enabled the `/phone/open` lease includes top-level `phoneExports: 1`. Require both this value and a Connect document. No export events reach older clients. The optional HTTPS host has no such routes.

Use the write rules above, including the exact Origin, `X-Elevenex-Document`, `X-Elevenex-Phone: 1` and `Content-Type: application/json`. All three operations are POSTs without a query. Bodies accept exactly the fields shown, once each, within 1024 bytes. Use a fresh lowercase UUIDv4 as `requestId` for each deliberate selection.

| Path | Body | Reply |
| --- | --- | --- |
| `/phone/{scope}/exports` | `{"taskId":4,"artefactId":"notes","revision":7,"requestId":"12345678-9abc-4def-b012-3456789abcde"}` | 202 with `{"requestId":"12345678-9abc-4def-b012-3456789abcde","status":"pending"}` once staged |
| `/phone/{scope}/exports/status` | `{"requestId":"12345678-9abc-4def-b012-3456789abcde"}` | 200 with only `requestId` and `status` |
| `/phone/{scope}/exports/cancel` | Same as status | 200 with the resulting status for that ID, leaving other operations and completed outcomes alone |

Both numbers must be positive safe integers. The artefact ID follows the ordinary read rules. Rust reads exactly `GET /api/desktop-workspace/tasks/{taskId}/artefacts/{artefactId}?revision={revision}` through the authenticated engine stream and checks identity, format and byte count. Text, Markdown and validated chart JSON retain their original UTF-8 bytes as `text/plain` with a `.txt` basename, up to 512 KiB. No HTML, bundles or images are offered. The existing image check verifies encoding and length only.

Status progresses through `preparing`, `pending` and `claimed`. Terminal values are `saved`, `cancelled`, `expired`, `failed` and `unknown`. Cancellation during the engine read can also return 200 with `cancelled` on the original start request. Only a confirmed native save warrants success. A cancellation or expiry after any chunk was delivered yields `unknown`. If a response is lost, check status in the same live scope. Missing status, lost authority or an interrupted write may leave the result unknown. Never replay a request automatically.

There is one reservation, including work in progress. A repeated ID, concurrent start or exhausted receipt budget (256 starts per scope) returns 429. Unknown IDs return 400, disabled exports or excluded formats 403, stale scope 409, oversized requests 413 and unavailable or inconsistent engine reads 503. The 30-second engine read deadline and 180-second absolute reservation lifetime do not extend on polling or reading.

### Native Files protocol

Use the same handle and single serial event reader. Each event has `"type":"export"`, `event` as below and a native-only `claimId` of 64 lowercase hex characters. All listed fields are required. Keep these events, bytes, IDs and picker destinations out of logs, URLs, persisted UI state and the WebView. Free each C event as usual. A chunk event can exceed 256 KiB with JSON overhead.

| `event` | Additional fields |
| --- | --- |
| `offer` | `machineId` matching workspace `id`, numeric `port`, `scopeId`, `source` such as `{"kind":"artefact","taskId":4,"artefactId":"notes","revision":7}`, `label`, `basename`, `mime`, `total` in bytes |
| `claimed` | `total` |
| `chunk` | `offset`, `total`, `base64` in standard padded Base64 |
| `ended` | Terminal `status` for a previously delivered offer. Dismiss its UI and discard local buffers. Workspace closure also ends all outstanding work. |

For these commands `ex_mobile_send` validates the transition immediately. A result of 1 accepts it and 0 refuses it. Stop on refusal. Match every response to the active handle, workspace and claim. No other fields are accepted.

1. Show one confirmation for the current machine, source, proposed basename and size. Treat the sanitized label as untrusted display text. Never derive paths from it. Decline with `{"type":"export-cancel","claimId":"<claim>"}`. After explicit approval send `{"type":"export-claim","claimId":"<claim>"}` once and await `claimed`.
2. Keep the same live workspace only for a deliberate system picker round trip. Continue processing invalidations. Before reading or writing check that the user returned to the same operation. On picker dismissal send `export-cancel`. Ordinary dismissal, logout, machine or account change, scope replacement and transport loss revoke access. Ignore late picker callbacks and discard any copies already delivered.
3. Send `{"type":"export-read","claimId":"<claim>","offset":0}`. Wait for exactly one chunk. Verify claim, offset, fixed total and decoded size of `min(196608, total - offset)`. Write those bytes unchanged, then advance by that size. No parallel reads, arbitrary lengths, duplicate offsets, text decoding or final empty read.
4. Send `{"type":"export-finish","claimId":"<claim>","outcome":"saved"}` only after all bytes and confirmed provider completion. Use `failed` for definite failure or `unknown` if completion is uncertain. Await `ended` while the workspace remains live. Rust cannot roll back a provider write.

### Verified browser downloads

The [Rust adapter](../apps/engine/crates/phone-host/src/browser/download.rs) owns a single review on the task’s existing authenticated browser viewer. Require `phoneDownload: 1` on live state and an acknowledged visible, interactive panel layout. The selected tab must be active, ready, human-controlled and outside element picking. Previewing a tab or receiving a site request does not start a review.

The WebView sends only the following additional messages over that viewer, with increasing positive IDs in the ordinary `{id, method, body}` envelope.

| Method | Exact body | Result |
| --- | --- | --- |
| `inspectDownload` | `{tabId, requestId, generation}` for a ready workflow | `{reviewId, name, origin, size}` with the original HTTP(S) origin or explicit null |
| `saveDownload` | `{reviewId, operation}` with the returned review ID and a fresh UUIDv4 | `{requestId: operation, status}` with `preparing`, `expired` or `failed`. Use the export status and cancel routes above. |
| `dismissDownload` | `{reviewId}` | null. Retires only that review and any pending selection. |

Rust binds a fresh review ID to the verified [browser-host inspection](../apps/browser-host/README.md#private-download-review). Only the explicit second tap can reserve the shared slot through the implementation of `PhoneHost::select_download`. A review expires after two minutes. Reserve 683 consecutive viewer IDs starting at the save message ID for private, serial 48 KiB reads. Each upstream receipt must match its transaction, token, offset, fixed size and canonical Base64 length. Each step has a 30-second deadline within the absolute reservation lifetime. The viewer token, bytes and native claim stay out of WebView. A failed read requires fresh inspection. No retry or desktop transfer fallback exists.

The adapter admits 1 byte through 32 MiB. Empty files can be inspected only. The reported name is isolated display text. A known origin must also fit the native bare HTTP(S) origin rules (300 bytes). The native source is `{"kind":"download","taskId":4,"origin":"https://example.test"}` with explicit null when unknown. The proposal is `download-4.bin` with `application/octet-stream`. Only `offer_verified` passes the complete checked bytes to native review. Loss of the viewer, workflow, generation or workspace revokes access through the picker. One deliberate Files round trip can retain this viewer while hidden. Returning checks the receipt in the same scope.

Inspection, leaving review, cancellation and successful saving leave the browser’s copy in place. Only **Discard download… → Discard** sends the existing workflow cancellation command. Browser expiry or teardown also removes that copy.

## Build and offline checks

Use the repository's locked pnpm installation, Node, Rust and platform tools. From the repository root build the phone assets before packaging or running the full trial. The default debug controller tests run without Angular assets. The server and other engine packages can be built independently with their own `-p` selectors.

```sh
pnpm phone:build
cd apps/engine
cargo fmt -p mobile -p phone-host -- --check
cargo clippy --locked --offline -p mobile -p phone-host --all-targets -- -D warnings
cargo test --locked --offline -p mobile -p phone-host
cargo test --locked --offline -p mobile --lib tests::login
cargo test --locked --offline -p mobile --lib -- tests::trial --ignored
cargo build --locked --offline -p mobile
```

The two trial tests use the desktop fixture in `crates/connect/tests/desktop`, disposable identities, real peer TLS, `remote::run` and an in-process engine HTTP fixture. They exercise login cancellation, vault ordering and failure, signed management, restore, failed handshakes, launch replay refusal, grant retirement, draft recovery, loss of sharing and revocation. The workspace trial also requests a pinned report, rejects a cross-handle claim and drives the Files ABI through a simulated provider completion. The trials do not execute Angular, a native WebView or an OS picker.

For a separate automation client, start the following child with **private stdin and stdout pipes**, set `ELEVENEX_TEST_RELAY_PORT` to the disposable local Connect fixture's port, and use only synthetic data. The driver starts signed out in a temporary directory. Send one command per line, read only stdout lines beginning with `{`, acknowledge stores in order and close stdin to stop. Never send this stream to a terminal or log. The driver refuses terminals. The port variable has no effect on a library build.

```sh
cargo test --offline --locked -p mobile --lib -- --ignored --exact tests::local_driver --nocapture --format terse
```

For the C ABI trial on Windows gnullvm, use the same Cargo target directory and put llvm-mingw on PATH. From `apps/engine` run

```powershell
$out = if ($env:CARGO_TARGET_DIR) { "$env:CARGO_TARGET_DIR/debug" } else { "$PWD/target/debug" }
clang -Wall -Wextra -Werror crates/mobile/tests/abi.c "$out/libelevenex_mobile.dll.a" -o "$out/abi.exe"
& "$out/abi.exe" $out
```

The import library loads the actual DLL beside the test. On Linux link the shared object with `cc -pthread crates/mobile/tests/abi.c -Ltarget/debug -Wl,-rpath,'$ORIGIN' -lelevenex_mobile -o target/debug/abi` and run `target/debug/abi "$PWD/target/debug"` with the default Cargo target directory.

### Native libraries

On macOS with Xcode and the Rust target installed, run `cargo build --locked --offline --release -p mobile --target aarch64-apple-ios` for the device static archive `target/aarch64-apple-ios/release/libelevenex_mobile.a`. Use `aarch64-apple-ios-sim` for an Apple Silicon simulator.

For Android API 30 on Windows, set `ANDROID_NDK_HOME` to NDK r30 and use installed target libraries. If using a separate matching Rust sysroot, set `MOBILE_RUST_SYSROOT` to its absolute path. Apply it only to the cross targets.

```powershell
$bin = "$env:ANDROID_NDK_HOME/toolchains/llvm/prebuilt/windows-x86_64/bin"
foreach ($target in 'aarch64-linux-android', 'x86_64-linux-android') {
    $suffix = $target.Replace('-', '_')
    $prefix = 'CARGO_TARGET_' + $suffix.ToUpperInvariant()
    $flags = "-Clink-arg=--target=${target}30 -Clink-arg=-Wl,-z,max-page-size=16384"
    if ($env:MOBILE_RUST_SYSROOT) { $flags = "--sysroot=$env:MOBILE_RUST_SYSROOT $flags" }
    Set-Item "Env:${prefix}_LINKER" "$bin/clang.exe"
    Set-Item "Env:${prefix}_RUSTFLAGS" $flags
    Set-Item "Env:CC_$suffix" "$bin/${target}30-clang.cmd"
    Set-Item "Env:AR_$suffix" "$bin/llvm-ar.exe"
    cargo build --locked --offline --release -p mobile --target $target
    if ($LASTEXITCODE) { throw "Build failed for $target" }
}
```

Each `<target>/release/libelevenex_mobile.so` goes with the matching JNI adapter. Check the five exports and 16 KiB LOAD alignment before packaging. Native signing, installation and live account testing are separate steps.
