# Elevenex for iPhone and iPad

The app uses **Elevenex Connect** only. Follow the [phone walkthrough](../../docs/phone-start.md) to sign in, compare codes and open a shared machine.

## Using Connect

- Tap the person icon (**Account and privacy**) on **Machines**. In **Account** you can review devices, enable **Lock Elevenex** and sign out. Changing the lock requires device authentication. Check removal on another approved device if sign-out was interrupted.
- On Desk, tap the machine name and **Back to Machines**, or swipe down with two fingers in the workspace. The leading-edge Back gesture uses page history first. At the root it returns to Machines. A hardware keyboard supports ⌘[ for Back and ⇧⌘M for Machines. VoiceOver has Escape and a Show machines action. The Home Screen shortcut also returns to Machines.
- Returning to Machines closes the web session. Reopen the same machine to resume [saved writing](../../docs/phone.md#resume-writing-in-connect). Copy edits with storage warnings before leaving. Check the task or chat before repeating an interrupted action.

### Save to Files

On a shared machine, choose **Save to Files** for an eligible pinned report. Review the machine, task, report ID and revision, file name, type and exact byte count. The label comes from the source and may be misleading. **Cancel** declines the request. **Save** prepares a private copy and opens Files so you can choose its destination.

Text, Markdown and chart JSON keep their original bytes in a `.txt` file (up to 512 KiB). The native app also accepts verified browser downloads up to 32 MiB as `.bin` and shows the original site or **Unknown**. These offers require a trusted Rust browser adapter. Ordinary web downloads stay blocked.

Leaving the workspace, locking the app or losing access stops the transfer. If a Files provider was already copying, it may have saved a file even after cancellation or an interruption. Check the destination before trying again. Elevenex never retries a save automatically.

## Build the native app

Use a Mac with Xcode 16.3 or later and iOS device and simulator SDKs at 18.4 or later. Prepare the [offline caches and Rust targets](../../docs/phone-build.md#ios). From the repository root run

```sh
pnpm phone:ios
```

This builds the **unsigned simulator app** and Rust libraries for the Mac's simulator architecture and arm64 devices. To try the app on a booted iOS 18.4 or newer simulator, select its UUID from the list. Run from the repository root.

```sh
xcrun simctl list devices booted
UDID='replace-with-your-booted-iOS-simulator-UUID'
xcrun simctl install "$UDID" apps/ios/artifacts/DerivedData/Build/Products/Debug-iphonesimulator/Elevenex.app
xcrun simctl launch "$UDID" app.elevenex.phone
```

For a physical iPhone or iPad, the arm64 library alone is insufficient. Use `apps/ios/Elevenex.xcodeproj` in Xcode. Select the **Elevenex** scheme and a connected device running iOS or iPadOS 18.4 or later with Developer Mode enabled. Running on the device requires a separately signed build with an authorized development team, certificate and matching provisioning profile. The pnpm command does not provision, sign or install a device app.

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

For a focused offline Files trial run `swift test --scratch-path artifacts/core-tests --filter ExportTests`. The suite drives synthetic offers through the same parser, transfer controller and temporary writer, with a simulated confirmation and picker. It compares binary content across a chunk boundary, interrupts transfers and delivers late callbacks. The hosted suite also checks file protection, backup exclusion, workspace ownership and review layout. Neither suite exercises an external Files provider.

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
- The workspace opts into the [native Files protocol](../../docs/phone-connect.md#native-files-protocol). `ExportTransfer` binds the offer to its machine and port. Rust supplies the scope on the offer and enforces its lifetime with the claim. The serial reader keeps processing revocations while `ExportCopy` writes one validated chunk at a time off the main actor. Only an intentional picker round trip can survive a covered scene, and locking cancels it. Only a confirmed [export-as-copy destination](https://developer.apple.com/documentation/uikit/uidocumentpickerdelegate/documentpicker%28_%3Adidpickdocumentsat%3A%29) can yield a saved receipt.
- Export staging uses unique, protected, backup-excluded temporary directories. The app discards its copy on exit and sweeps abandoned copies at launch. Provider URLs never become cleanup targets. Attachments use the separate system import picker. The app declines directory, camera, microphone and motion requests. The client adds no telemetry. The Connect service and selected host handle account metadata and workspace operations as described in the Connect guide. Local Instrument Sans and Geist Mono faces ship with their SIL licenses.
