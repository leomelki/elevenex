# Elevenex for iPhone and iPad

The native **Machines** screen uses [Elevenex Connect](../desktop/src/connect/README.md). Sign in with the same provider as your other devices. Google and GitHub identities are separate even when they share an email address. A phone is an access-only device. Sharing is configured on the desktop or Linux server.

## Using Connect

1. Choose Google or GitHub. Read the sign-in code **before** tapping **Open browser**. Compare it in the system browser and cancel if it differs. Return to Elevenex after completing provider sign-in.
2. When approval is required, open **Account** on an approved device. Compare the **second** code on the requesting and approved devices. Confirm on the phone and approve on the other device only when every group matches. Waiting for approval never grants access.
3. Choose an online desktop or server. Machines lists shared hosts, including offline ones. Account also lists access-only devices and pending requests. Review the name, account and code before approving, rejecting or revoking. Approval grants control of shared machines and the ability to approve other devices.
4. To switch, tap the machine on Desk or swipe down with two fingers. The leading-edge Back gesture uses page history first. At the root it returns to Machines. A hardware keyboard supports ⌘[ for Back and ⇧⌘M for Machines. VoiceOver has Escape and a Show machines action. The Home Screen shortcut also returns to Machines.
5. Returning to Machines disconnects and discards the web session. A fresh open or retry may lose unsaved page state. Check durable work before repeating an interrupted action. When offline, check the network and refresh. Check sharing on the host if it stays offline. A stalled workspace can be closed from the Home Screen shortcut and reopened.
6. In **Account**, enable **Lock Elevenex** to require device authentication after backgrounding or a cold launch. Changing the setting requires authentication. An opaque window covers interruptions even with the lock off. Sign out from Account and check removal on another approved device if connectivity was interrupted.

## Build the native app

On a Mac with Xcode 16.3 or later and iOS 18.4 or newer device and simulator SDKs, follow the [local phone build guide](../../docs/phone-build.md) for the offline cache and Rust targets. From the repository root run

```sh
pnpm phone:ios
```

The command builds the production phone assets, compiles the release engine for the Mac's simulator architecture and arm64 devices, checks all five C exports in each archive and calls `sh scripts/ios.sh build` from `apps/ios`. The unsigned simulator app is `apps/ios/artifacts/DerivedData/Build/Products/Debug-iphonesimulator/Elevenex.app`.

The shared scheme is **Elevenex** and the bundle ID is `app.elevenex.phone`. The 18.4 deployment target provides the WebKit Files panel delegate. Debug and Release link `apps/engine/target/<triple>/release/libelevenex_mobile.a` directly. The Xcode target selects the triple by SDK and architecture. A universal simulator destination needs both simulator triples. The module map in `Elevenex/CMobile` exposes the five C declarations.

### Separate release signing

Only with explicit authorization and existing signing assets, run `sh scripts/ios.sh archive /absolute/path/to/private.xcconfig` from `apps/ios` on a Mac. This writes an xcarchive under `apps/ios/artifacts/` without requesting provisioning changes, exporting or uploading. Distribution requires a privacy and export review of the linked service and a device test.

## Offline verification

Run the following from `apps/ios` with Python 3.10+, Clang and Swift 6.1+ on macOS or Linux. Windows can run the Python check directly and the shell script in WSL. The script runs the C fixture and freestanding Apple-target module imports first. It fails explicitly if the Swift parse and XCTest steps cannot run.

```sh
python3 scripts/check.py
sh -n scripts/portable.sh
sh scripts/portable.sh
```

The Python check traces both Xcode targets, SDK and architecture choices, the shared scheme, plists, icon and font registration. SwiftPM exercises the actual Swift client with a deterministic, test-only C implementation under `Tests/Fixture`. It checks command encodings, memory ownership, store acknowledgements, fail-closed behavior, review freshness, browser and navigation limits, launch consumption, legacy lock settings and lifecycle. The C transcript alone checks the fixture and declarations. It cannot verify the Swift client or the Rust implementation.

For optional hosted tests, use an **already booted, disposable simulator** with no saved account. Keep it offline. From the repository root, select its UDID explicitly. The command rebuilds both libraries and the simulator app before checking the simulator state and running the hosted suite.

```sh
xcrun simctl list devices booted
UDID='replace-with-the-booted-disposable-iPhone-simulator-UUID'
pnpm phone:ios --test "$UDID"
```

The tests inject an in-memory command recorder, use a random Keychain service and cancel workspace preparation before network access. No provider, grants or real host are needed.

The hosted cases exercise the scene model, stale callbacks, browser gating, offscreen SwiftUI sizing in both themes, local fonts, Keychain round trips, WebKit rules, UA and cookie isolation. Inspect Machines and Account on a disposable simulator at narrow widths in both themes with Dynamic Type, VoiceOver and Reduce Motion. Check that the lock and privacy curtain hide interruptions. Keep real enrollment and device trials separate from offline validation. A parse, host-side test or simulator build cannot establish a working signed launch or live Connect session.

## Interface and ownership

- The engine owns provider redemption, certificates, account membership, presence, relay transport and the loopback gateway. It emits an initial state after creation and subsequent authoritative snapshots. Device comparison codes follow the desktop four-group uppercase hex format. The app expects ordered events, a single live workspace per handle and a direct HTML entry response without redirects.
- `Elevenex/Core/MobileClient.swift` consumes NUL-terminated UTF-8 events on a bounded blocking read off the main thread. A queued command is never treated as approval. A vault event requires an explicit string or null. The app writes or deletes the opaque value before sending `stored`. The Keychain item is non-synchronizing and `WhenUnlockedThisDeviceOnly`. There is no plaintext fallback. The engine receives a private, file-protected, backup-excluded Application Support directory. Upgrades read only the prior lock setting. Old addresses and persistent website profiles are never opened.
- `ConnectFlow` owns the native review and browser steps. Only an explicit tap can send the exact HTTPS Connect start URL with a 43-character base64url path token to the system browser. Native UI never displays raw engine errors. `PhoneModel` owns scene protection, stale-event checks, cancellation and one workspace. Cancelling an unfinished open retires the handle because workspace events carry a device ID without a request ID.
- `Elevenex/Web` creates a fresh nonpersistent WKWebView with content rules before each load. Only the initial native GET to `http://127.0.0.1:<port>/phone/` carries `X-Elevenex-Launch`. The UA appends `ElevenexPhone/1 ElevenexConnect/1`. The sole ATS exception is the literal loopback address. Navigation and response checks bind the exact port. The same-origin top-level GET to `/phone/machines` is intercepted and disconnects. Reload obtains a new launch. The gateway must keep assets, API calls and sockets on the same origin and enforce CSP and session checks. The browser has no native JavaScript bridge.
- Files uses the system import picker and temporary copies. The app declines directory, camera, microphone and motion requests. The client adds no telemetry. The Connect service and selected host handle account metadata and workspace operations as described in the Connect guide. Local Instrument Sans and Geist Mono faces ship with their SIL licenses.
