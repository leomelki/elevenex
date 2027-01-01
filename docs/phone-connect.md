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
| `sign-in` | `provider` is `github` or `google`, `name` is the phone label |
| `confirm` | `code` from the pending comparison |
| `approve`, `revoke` | Reviewed device `id` and matching `code` |
| `open` | Verified machine `id` |
| `stored` | Integer `id` from the store event and boolean `ok` |
| `disconnect`, `sign-out`, `refresh` | None |

| Event | Native handling |
| --- | --- |
| `state` | Replace the snapshot. `phase` is `signed-out`, `signing-in`, `pending`, `online` or `offline`. Optional fields are `account`, `confirmed`, `code` and `error`. Each entry in `devices` has `id`, `name`, `code`, `host` (server, desktop or null), `local`, `pending` and `online`. |
| `browser` | Offer the exact `url` in the system browser after a tap on the page displaying the first code. The only accepted address is `https://connect.elevenex.app/auth/start/` followed by 43 base64url characters. |
| `store` | Atomically replace the native vault item with opaque string `value`, or delete it on explicit null. Send `stored` with that `id` and the durable result. Never forward the event to UI or WebView. |
| `workspace` | Use `id`, `name`, `port` and a single-use 64-character lowercase hex `launch` for the requested machine only. |
| `closed` | Dismiss the opening or active view for `id`. Optional `error` indicates failure. A new open is required to reconnect. |

## Authorization and lifetime

Each login uses a fresh identity. Compare the first code in the browser. Sign-out cancels an unfinished login. For a subsequent device, compare the second code on an approved device and this phone. Both explicit local confirmation and a verified upstream grant are required. The account root is already confirmed. Review the current account, ID and comparison before signing a management action. The viewer verifies the signed directory, pins the root, and retains local revocations even across directory rollback.

The vault contains the result of `Viewer::save`. A claim, confirmation or revocation must be acknowledged before using the update. A missing acknowledgment times out after 30 seconds. On failure the controller disables access and requests an erase. A failed erase is terminal for this handle. Surface storage errors and resolve them before restarting. Remote self-removal is best effort. If interrupted or offline, check removal from another approved device.

Restore starts offline with no cached authority. A live authenticated watch and a fresh directory are required to dial. Invalidations coalesce over 150 ms. Loss of the watch, a 60-second ping gap or a directory failure cancels links and clears the directory. Reconnect backs off from 500 ms to 30 seconds. An unauthorized response retires enrollment. Disconnect leaves committed drafts under the private enrollment directory. Sign-out and local enrollment revocation drain the host and remove only that directory.

Each open authenticates the selected peer, follows its encrypted bridge to readiness and gives [phone-host](../apps/engine/crates/phone-host/README.md) an opener bound to that link and engine version. Changing or losing the selected host retires the view. Grant cleanup uses the same link and is best effort if transport ends.

Append `ElevenexPhone/1 ElevenexConnect/1` to the user agent. Make one native GET to `http://127.0.0.1:<port>/phone/` with `X-Elevenex-Launch: <launch>`. Disable redirects and proxies. Confine the WebView to that exact origin, retain the document CSP, and intercept a same-origin top-level GET to `/phone/machines` to disconnect and return to native Machines. Reload requires a new open. Keep the document proof in memory as specified by phone-host. Never put vault data, Connect credentials, launch values or proofs in logs, URLs, debug output or a JavaScript bridge.

### Phone requests

The renderer pins each fetch to the current document origin and a named phone route. Connect also requires the exact validated loopback launch origin, including its port. It sends the document proof and omits cookies. The HTTPS browser uses same-origin cookies. Both reject redirects.

Reads and event streams use Fetch mode `same-origin`. WebKit 26.5 can send a null Origin for writes in that mode when the referrer is empty. For writes only, including lease renewal and keepalive close, use mode `cors` with `referrer: ''` and `referrerPolicy: 'strict-origin'` on the pinned same-origin URL. This preserves the browser's exact Origin without sending a Referer. Both hosts still require that Origin and grant no cross-origin access. Never replay a write after renewing a stale lease.

## Build and offline checks

Use the repository's locked pnpm installation, Node, Rust and platform tools. From the repository root build the phone assets before packaging or running the full trial. The default debug controller tests run without Angular assets. The server and other engine packages can be built independently with their own `-p` selectors.

```sh
pnpm phone:build
cd apps/engine
cargo fmt -p mobile -- --check
cargo clippy --locked --offline -p mobile --all-targets -- -D warnings
cargo test --locked --offline -p mobile
cargo test --locked --offline -p mobile --lib -- tests::trial --ignored
cargo build --locked --offline -p mobile
```

The two trial tests use the desktop fixture in `crates/connect/tests/desktop`, disposable identities, real peer TLS, `remote::run` and an in-process engine HTTP fixture. They exercise login cancellation, vault ordering and failure, signed management, restore, failed handshakes, launch replay refusal, grant retirement, draft recovery, loss of sharing and revocation. They do not execute the Angular page or native WebView.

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
