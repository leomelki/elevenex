# Elevenex for iPhone and iPad

The native **Machines** screen uses [Elevenex Connect](../desktop/src/connect/README.md). Sign in with the same provider as your other devices. Google and GitHub identities are separate even when they share an email address. A phone is an access-only device. Sharing is configured on the desktop or Linux server.

## Using Connect

1. Choose Google or GitHub. Read the sign-in code **before** tapping **Open browser**. Compare it in the system browser and cancel if it differs. Return to Elevenex after completing provider sign-in.
2. When approval is required, open **Account** on an approved device. Compare the **second** code on the requesting and approved devices. Confirm on the phone and approve on the other device only when every group matches. Waiting for approval never grants access.
3. Choose an online desktop or server. Machines lists shared hosts, including offline ones. Account also lists access-only devices and pending requests. Review the name, account and code before approving, rejecting or revoking. Approval grants control of shared machines and the ability to approve other devices.
4. To switch, tap the machine on Desk or swipe down with two fingers. The leading-edge Back gesture uses page history first. At the root it returns to Machines. A hardware keyboard supports ⌘[ for Back and ⇧⌘M for Machines. VoiceOver has Escape and a Show machines action. The Home Screen shortcut also returns to Machines.
5. Returning to Machines disconnects and discards the web session. A fresh open or retry may lose unsaved page state. Check durable work before repeating an interrupted action. When offline, check the network and refresh. Check sharing on the host if it stays offline. A stalled workspace can be closed from the Home Screen shortcut and reopened.
6. In **Account**, enable **Lock Elevenex** to require device authentication after backgrounding or a cold launch. Changing the setting requires authentication. An opaque window covers interruptions even with the lock off. Sign out from Account and check removal on another approved device if connectivity was interrupted.

## Release inputs and linking

Use Xcode 16.3 or later and the iOS 18.4 SDK or later. This deployment target provides the WebKit Files panel delegate. The shared scheme is **Elevenex** and the bundle ID is `app.elevenex.phone`. The workspace must include the matching `apps/engine/crates/mobile` implementation, the pnpm dependencies and the Rust target for each build. Use the existing toolchain. The simulator script targets the Mac's native architecture.

From the repository root, build the production phone assets **before** compiling the engine. This example builds the simulator library and the arm64 device library on a Mac. Repeat after changing phone assets or the engine.

```sh
pnpm phone:build
cd apps/engine
case "$(uname -m)" in
  arm64) sim=aarch64-apple-ios-sim ;;
  x86_64) sim=x86_64-apple-ios ;;
  *) exit 1 ;;
esac
export IPHONEOS_DEPLOYMENT_TARGET=18.4
for target in "$sim" aarch64-apple-ios; do
  cargo build --locked --release -p mobile --target "$target" --target-dir target
  xcrun nm -gU "target/$target/release/libelevenex_mobile.a" | grep ' _ex_mobile_'
done
cd ../ios
sh scripts/ios.sh build
```

Debug and Release link `apps/engine/target/<triple>/release/libelevenex_mobile.a` directly. The Xcode target selects the triple by SDK and architecture. Build both simulator triples for a universal simulator destination. The module map in `Elevenex/CMobile` exposes the five C declarations. A missing archive or symbol fails the app build. Xcode has no simulator substitute for the engine.

The unsigned simulator build goes to `artifacts/DerivedData/Build/Products/Debug-iphonesimulator/Elevenex.app`. A Release archive is a separate, developer-authorized step on a Mac with existing signing assets. `sh scripts/ios.sh archive /absolute/path/to/private.xcconfig` writes an xcarchive under `artifacts/` and does not request provisioning changes, export or upload. Distribution requires a privacy and export review of the linked service and a device test.

## Offline verification

Run the following from `apps/ios` with Python 3.10+, Clang and Swift 6.1+ on macOS or Linux. Windows can run the Python check directly and the shell script in WSL. The script runs the C fixture and freestanding Apple-target module imports first. It fails explicitly if the Swift parse and XCTest steps cannot run.

```sh
python3 scripts/check.py
sh -n scripts/portable.sh
sh scripts/portable.sh
```

The Python check traces both Xcode targets, SDK and architecture choices, the shared scheme, plists, icon and font registration. SwiftPM exercises the actual Swift client with a deterministic, test-only C implementation under `Tests/Fixture`. It checks command encodings, memory ownership, store acknowledgements, fail-closed behavior, review freshness, browser and navigation limits, launch consumption, legacy lock settings and lifecycle. The C transcript alone checks the fixture and declarations. It cannot verify the Swift client or the Rust implementation.

To run the hosted suite after linking the real simulator archive, use a **fresh disposable simulator** with no saved account. Keep it offline. The tests inject an in-memory command recorder, use a random Keychain service and cancel workspace preparation before network access. No provider, grants or real host are needed.

```sh
xcodebuild -list -project Elevenex.xcodeproj
xcrun simctl list devices available
UDID='replace-with-an-installed-disposable-iPhone-simulator-UUID'
sh scripts/ios.sh test "$UDID"
```

The hosted cases exercise the scene model, stale callbacks, browser gating, offscreen SwiftUI sizing in both themes, local fonts, Keychain round trips, WebKit rules, UA and cookie isolation. Inspect Machines and Account on a disposable simulator at narrow widths in both themes with Dynamic Type, VoiceOver and Reduce Motion. Check that the lock and privacy curtain hide interruptions. Keep real enrollment and device trials separate from offline validation. A parse, host-side test or simulator build cannot establish a working signed launch or live Connect session.

## Interface and ownership

- The engine owns provider redemption, certificates, account membership, presence, relay transport and the loopback gateway. It emits an initial state after creation and subsequent authoritative snapshots. Device comparison codes follow the desktop four-group uppercase hex format. The app expects ordered events, a single live workspace per handle and a direct HTML entry response without redirects.
- `Elevenex/Core/MobileClient.swift` consumes NUL-terminated UTF-8 events on a bounded blocking read off the main thread. A queued command is never treated as approval. A vault event requires an explicit string or null. The app writes or deletes the opaque value before sending `stored`. The Keychain item is non-synchronizing and `WhenUnlockedThisDeviceOnly`. There is no plaintext fallback. The engine receives a private, file-protected, backup-excluded Application Support directory. Upgrades read only the prior lock setting. Old addresses and persistent website profiles are never opened.
- `ConnectFlow` owns the native review and browser steps. Only an explicit tap can send the exact HTTPS Connect start URL with a 43-character base64url path token to the system browser. Native UI never displays raw engine errors. `PhoneModel` owns scene protection, stale-event checks, cancellation and one workspace. Cancelling an unfinished open retires the handle because workspace events carry a device ID without a request ID.
- `Elevenex/Web` creates a fresh nonpersistent WKWebView with content rules before each load. Only the initial native GET to `http://127.0.0.1:<port>/phone/` carries `X-Elevenex-Launch`. The UA appends `ElevenexPhone/1 ElevenexConnect/1`. The sole ATS exception is the literal loopback address. Navigation and response checks bind the exact port. The same-origin top-level GET to `/phone/machines` is intercepted and disconnects. Reload obtains a new launch. The gateway must keep assets, API calls and sockets on the same origin and enforce CSP and session checks. The browser has no native JavaScript bridge.
- Files uses the system import picker and temporary copies. The app declines directory, camera, microphone and motion requests. The client adds no telemetry. The Connect service and selected host handle account metadata and workspace operations as described in the Connect guide. Local Instrument Sans and Geist Mono faces ship with their SIL licenses.
