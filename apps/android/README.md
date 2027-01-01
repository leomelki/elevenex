# Elevenex for Android

Elevenex (`app.elevenex.phone`) requires Android 11 or later, a default HTTPS browser and a current, enabled Android System WebView. The app uses **Elevenex Connect** only. Follow the [phone walkthrough](../../docs/phone-start.md) to sign in, compare codes and open a shared machine.

## Machines and Account

- Sign in with the same provider as on your computer. Tap **Open browser** and compare all four groups at `connect.elevenex.app`. Cancel if any differ. After **Codes match** on the website, return to Elevenex and unlock if prompted. Checking starts automatically. If the browser left the app visible and the check didn’t start, tap **Check sign-in**. Keep the app open and connected. Any later **Confirm this phone** step uses a separate code on an approved device.
- **Cancel sign-in** ends the attempt. If it expires or Android closes the app during the handoff, start again with a new browser tab. If a local write fails, **Try again** reopens the local profile without repeating sign-in.
- On **Machines**, tap **Account** (or **Account · Review requests**) to inspect devices or sign out. Tap a device to review it. The shield opens **Privacy → App lock**. Returning from the browser or document picker can require unlocking again.
- From Desk, tap the machine name and **Back to Machines**. Android Back steps through workspace history first. Ctrl+M and the **Machines** launcher shortcut also return to the list. Reopening starts a new web session. [Saved writing](../../docs/phone.md#resume-writing-in-connect) can return for the same enrollment and machine.
- **Privacy → Clear private data** erases local data, including drafts, and closes the app. It cannot revoke remote access by itself. After local erasure or interrupted sign-out, check the phone on another approved device.

## Save to Files

On a connected machine, select **Save to Files** on a pinned result. Check the machine, task, report ID and revision. Text, Markdown and chart JSON keep their exact UTF-8 bytes in a plain text file up to 512 KiB. A verified task-browser download shows its original site or **Original site unknown** and proposes a binary file up to 32 MiB. Browser offers require the trusted task-browser adapter. The ordinary WebView download path stays disabled.

The label comes from the source and may be misleading. Check the proposed name, type and byte count below it. **Choose location** opens Android’s system document picker. Choose where to save, then return and unlock Elevenex if prompted. **Cancel**, Back or Escape dismiss the review. Stay in the workspace until the save finishes.

The controller’s three-minute limit starts at reservation. Leaving outside the picker round trip, losing access or recreating the activity interrupts the operation. Check Files before trying again, especially after an unconfirmed save. A provider may have created an empty, partial or complete copy. Elevenex never retries automatically or deletes a provider document.

## Build the native app

Prepare the [Android tools, Rust targets and offline caches](../../docs/phone-build.md#android). From the repository root run

```sh
pnpm phone:android
```

This produces an **unsigned release APK and App Bundle** for arm64-v8a and x86_64. Neither is ready for direct installation. The command also prepares the Rust libraries for a separate debug build.

### Install a debug build

Use your own authorized test phone with USB debugging or an emulator. You need SDK Platform Tools and a compatible ABI. Run the following in PowerShell from the repository root after running `pnpm phone:android`. If you set `CARGO_TARGET_DIR`, use its absolute path for `$rust`. Select the intended serial from the devices marked `device`.

```powershell
$rust = Join-Path $PWD 'apps/android/artifacts/rust'
$adb = Join-Path $env:ANDROID_HOME 'platform-tools/adb.exe'
Set-Location apps/android
.\gradlew.bat --offline --no-daemon --no-scan "-Pandroid.builder.sdkDownload=false" "-PmobileTargetDir=$rust" :app:assembleDebug
if ($LASTEXITCODE) { throw 'Debug build failed' }
& $adb devices
$serial = Read-Host 'Device serial'
& $adb -s $serial install -t app/build/outputs/apk/debug/app-debug.apk
```

Wait for `Success`, then open **Elevenex** on that device. This uses Gradle's debug signing configuration. If Android reports a signing conflict, use a separate test device to preserve existing app data.

### Low-level Gradle and release signing

Gradle alone expects `<mobileTargetDir>/<target>/release/libelevenex_mobile.so`. The pnpm command supplies `apps/android/artifacts/rust` or the explicit `CARGO_TARGET_DIR` as `-PmobileTargetDir`. Direct Gradle builds default to `apps/engine/target`. The JNI adapter uses NDK API 30. Both ABIs are included by default. For a separate single-ABI trial, use `-PphoneAbis=x86_64` or `-PphoneAbis=arm64-v8a`.

Release signing and distribution are separate. Keep signing keys and SDK settings outside source control. `pnpm phone:android` has no signing or installation option.

## Native boundaries

- `ConnectPages` owns the native flow. `ConnectState` checks the current account, membership, code and presence when acting. Only a user tap during an active login opens the canonical browser start URL, in the default browser. A domain-specific deep link cannot receive that handoff.
- Android opts in with `waitForBrowser`. After a successful launch, `MainActivity` and `ConnectPages` send `login-visible` for the current comparison code on focused, unlocked return and on leaving. A missing network holds the check until connectivity returns in the foreground. Visibility changes have no response timer. The controller owns expiry, pending polls and any in-flight claim. Only recognized `loginIssue` values select specific recovery text. Browser state stays in memory.
- `PhoneApplication` serializes `ConnectClient` lifetimes across activity recreation. One worker consumes UTF-8 events through `mobile_jni.c`. Each returned string is freed. The engine is expected to emit an initial state, serialize disconnect before a subsequent open and supply the desktop comparison format of four uppercase hexadecimal groups. A refusal, invalid event or inaccessible vault fails closed. No mutation is replayed.
- The engine profile and vault live in the app’s private no-backup directory. `EncryptedVault` seals opaque values with AES-256-GCM and a non-exportable Android Keystore key. A store acknowledgment follows atomic replacement or deletion. Unreadable state never silently becomes a new enrollment. Android backup and device transfer are excluded.
- `LaunchRequest` performs one direct native GET to `http://127.0.0.1:<port>/phone/` with `X-Elevenex-Launch`, no proxy and no redirects. Both clients append `ElevenexPhone/1 ElevenexConnect/1` to the WebView user agent. The [private gateway](../../docs/phone-connect.md#phone-requests) serves HTML with a restrictive CSP and a document proof. Connect requests omit cookies. The launch value never enters a URL, page, JavaScript interface or persistent WebView header.
- `Workspace` confines navigation and intercepted resources to this exact literal origin and port. A top-level GET to `/phone/machines` returns to Machines and disconnects. Popups, file and content URLs, downloads, TLS exceptions, HTTP auth, permission requests and service worker networking are disabled. The gateway must enforce same-origin, authenticated requests and a CSP covering scripts, WebSockets, frames, base URLs and forms. WebView cannot intercept all redirect hops or WebSocket requests. Cookies span ports, so opening waits for web storage cleanup and successful cookie deletion.
- `AttachmentPicker` uses Android’s system document picker for up to eight documents. Only readable document URIs from that result reach the original live, unlocked page. No persistent URI grants or storage, camera, microphone or LAN permissions are requested.
- Android opts into [native exports](../../docs/phone-connect.md#native-files-protocol) on open only when a system create-document picker resolves for both types. The existing serial reader validates events, binds the offer to its controller and invalidates it before posting revocations to the UI. The host owns the live scope and its deadline. Android checks its UUID, matches machine and port and uses only that offer’s claim. The native page shares the secure window and pause shield. Only the next activity request number survives recreation.
- `SaveFiles` owns the review and picker. `SaveTransfer` requests one chunk at a time after the matching result, foreground and unlock. `SaveDocument` checks the single writable document URI and temporary grant. A provider worker opens it only after Rust admits the first read. A separate worker can cancel the open or close an interrupted descriptor with an error. Success requires all bytes, a synced regular file of the expected length, successful close and the controller’s saved receipt. Pipes and uncertain completion report unknown. Provider-side cloud synchronization is outside this confirmation.

The launcher vector preserves the paths from `elevenex-logo.svg`. Light and dark values follow the project's design tokens. Local variable TTFs match desktop's pinned [Instrument Sans](https://github.com/Instrument/instrument-sans/tree/7fa22308a3d0c94ee2b3cd537a1196b65db34a3e/fonts/variable) and [Geist Mono](https://github.com/vercel/geist-font/tree/1d6dfdb6e58c0ddd841c1e24e59aef01ec3916e4/fonts/GeistMono/variable) sources. Both SIL Open Font Licenses ship under `app/src/main/assets/licenses/`.

## Offline verification

From `apps/android` with the SDK, JDK and caches configured, run these checks without a device or engine build.

```powershell
.\gradlew.bat --offline --no-daemon --no-scan "-Pandroid.builder.sdkDownload=false" :app:check :app:lintDebug :app:lintRelease :app:compileDebugAndroidTestJavaWithJavac
.\app\src\checks\host\check.ps1 -Layoutlib 'C:\path\to\layoutlib'
```

The first command includes host policy, authenticated storage and navigation tests, plus Android compilation and lint. The Windows x64 script uses NDK Clang, JDK 21 and a local Android Layoutlib directory containing the framework `org.json` classes. It builds a host-only DLL under `artifacts/binding`, exercises JNI with `-Xcheck:jni`, verifies UTF-8, handle width, free/close, store acknowledgments and cancellation, and runs an ephemeral loopback HTTP test. Fixtures never go into the app.

For Files alone, `:app:checkPolicies` runs `SaveChecks` with in-memory destinations and controlled callbacks for picker return, lock, revocation, expiry, partial writes and unconfirmed completion. The host script also checks hostile JSON, origin and filename proposals, exact keys, opt-in and full-size Base64 events. Neither check opens the Android picker.

## Disposable Android WebView trial

From the repository root, build the production Angular entry and compile the instrumentation in isolation. This stage needs no mobile library, APK signing or device. Gradle copies the built entry and its web assets from `apps/desktop/phone` into the test APK's `assets/phone`. The app has no test asset source or test entry point.

```powershell
$env:NG_CLI_ANALYTICS = 'false'
pnpm phone:build
if ($LASTEXITCODE) { throw 'Phone build failed' }
Set-Location apps/android
.\gradlew.bat --offline --no-daemon --no-scan :app:check :app:lintRelease :app:compileDebugAndroidTestJavaWithJavac :app:mergeProjectDexDebugAndroidTest :app:compressDebugAndroidTestAssets
```

Use only a fresh, disposable x86_64 AOSP emulator with a current Android System WebView, an unlocked screen and no accounts. Block all external traffic outside the guest. The trial needs only guest loopback. It sets `WebView.setNetworkAvailable(false)` before opening the workspace and checks that the production document reports `navigator.onLine === false` on both screens. Leave OS networking unchanged. The runner refuses an existing profile. Install both APKs before first launch and discard the guest after the trial.

With the real `x86_64-linux-android/release/libelevenex_mobile.so` built by `pnpm phone:android`, run from `apps/android`. If you set `CARGO_TARGET_DIR` for that build, use its absolute path for `$rust` below. Set `TEST_SERIAL` to the isolated emulator serial. APK assembly, including `:app:assembleDebugAndroidTest`, needs the real native pair.

```powershell
if ($env:TEST_SERIAL -notmatch '^emulator-[0-9]+$') { throw 'Select the disposable emulator' }
$rust = Join-Path $PWD 'artifacts/rust'
.\gradlew.bat --offline --no-daemon --no-scan "-PmobileTargetDir=$rust" -PphoneAbis=x86_64 :app:assembleDebug :app:assembleDebugAndroidTest
if ($LASTEXITCODE) { throw 'APK build failed' }
$adb = Join-Path $env:ANDROID_HOME 'platform-tools/adb.exe'
& $adb -s $env:TEST_SERIAL install -t app/build/outputs/apk/debug/app-debug.apk
if ($LASTEXITCODE) { throw 'App install failed' }
& $adb -s $env:TEST_SERIAL install -t app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
if ($LASTEXITCODE) { throw 'Test install failed' }
& $adb -s $env:TEST_SERIAL shell am instrument -w -r app.elevenex.phone.test/app.elevenex.phone.PhoneChecks
```

Require both result lines. The shell exit status alone is insufficient.

```text
INSTRUMENTATION_RESULT: stream=Passed 84 Connect checks, native pages, picker, Android Keystore and Angular WebView round trip
INSTRUMENTATION_CODE: -1
```

`PhoneChecks` checks signed-out startup, intent handling, privacy, pause shielding, picker flags and WebView policy. `PageChecks` keeps native directory interactions local. `DeviceChecks` reopens a temporary `EncryptedVault` through Android Keystore, checks authenticated storage and removes its unique key and directory.

The same runner exercises the Files review, the create-document intent, rejection of file paths and multiple results, exact bytes in a disposable private file and interrupted delivery through a local reliable pipe. It does not launch a picker or contact a document provider.

`WorkspaceChecks` owns one production `Workspace` in the resumed activity. `WorkspaceFixture` listens only on guest `127.0.0.1` and models one remote lease. The trial requires a single native launch, CSP nonce propagation, a visible commit, document-authenticated device restore and open, a Desk badge updated by the event stream, Angular Desk and Machine screens, Android taps, a navigation save and interception of `/phone/machines`. It checks for cookies, Web Storage, unexpected proof headers and exposed JavaScript bridges, then detaches the view, clears site data and closes the listener. It never signs in or requests a grant.

The test owns the workspace callbacks. Real account approval, browser handoff, Connect transport, the Rust gateway and release installation need separate verification. Inspect both themes, large text, narrow landscape, keyboard and TalkBack focus, interrupted transitions, reduced motion, app lock and Recents separately.
