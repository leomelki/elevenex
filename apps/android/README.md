# Elevenex for Android

Open `apps/android` in Android Studio. Elevenex (`app.elevenex.phone`) supports Android 11 and later, with a default HTTPS browser and an enabled, current Android System WebView. This phone is an access-only Connect device. It cannot publish a workspace.

## Machines and Account

1. On **Machines**, choose the same provider as on your computer. Google and GitHub create separate accounts even for the same email address.
2. Check the sign-in code **before** tapping **Open browser**. Continue at `connect.elevenex.app` only if the codes match, then return to Elevenex.
3. When asked to confirm this phone, open **Account** on an approved device. Select the request from **Android phone**. Check the second code on both devices, approve it there and confirm it here. A device name alone is insufficient. Cancel sign-in if anything looks wrong. The first device may go straight to Machines.
4. Choose an online shared desktop or server. To share a computer, use **Add this computer** on that computer. Private and pending devices appear only in **Account**. Selecting a device there opens a review before approval, rejection or revocation. An approved device can run commands on shared computers and approve more devices.
5. To switch, use **Change machine**, Back through the workspace history, Ctrl+M or the **Machines** launcher shortcut. Leaving closes that connection and clears the local web session. Unsent drafts may be lost. Retry and reload request a fresh connection. After process loss, unlock and choose a machine again.

The shield opens **Privacy**. Enable **App lock** to require a strong biometric or device credential on return, including after the browser or document picker. Pausing hides content. Secure windows protect screenshots and Recents. **Account → Sign out** retires this phone’s enrollment. Check removal from another approved device after an offline sign-out. **Clear private data** erases this app’s local data and closes the app. It cannot revoke a remote enrollment by itself.

## Build the native app

From the repository root, use the [local phone build guide](../../docs/phone-build.md) to check the offline caches and Rust targets. Set `JAVA_HOME` to JDK 21, `ANDROID_HOME` to the SDK with Platform 37.0 and Build Tools 36.0.0, and `ANDROID_NDK_HOME` to NDK r30. Use `--no-metrics` from the first invocation of the Android CLI if using it separately.

```sh
pnpm phone:android
```

This rebuilds the production phone assets, compiles the release engine for both `arm64-v8a` and `x86_64`, then runs the pinned Gradle wrapper offline. It verifies both native libraries in each output, including 16 KB alignment. The unsigned files are under `apps/android/app/build/outputs/` in `bundle/release/app-release.aab` and `apk/release/app-release-unsigned.apk`.

### Low-level Gradle and release signing

Gradle alone expects `<mobileTargetDir>/<target>/release/libelevenex_mobile.so`. The pnpm command supplies `apps/android/artifacts/rust` or the explicit `CARGO_TARGET_DIR` as `-PmobileTargetDir`. Direct Gradle builds default to `apps/engine/target`. The JNI adapter uses NDK API 30. Both ABIs are included by default. For a separate single-ABI trial, use `-PphoneAbis=x86_64` or `-PphoneAbis=arm64-v8a`.

Signing and distribution require separate authorization. Keep signing keys and SDK settings outside source control. The local build has no signing or installation option.

## Native boundaries

- `ConnectPages` owns the native flow. `ConnectState` checks the current account, membership, code and presence when acting. Only a user tap during an active login opens the canonical browser start URL, in the default browser. A domain-specific deep link cannot receive that handoff.
- `PhoneApplication` serializes `ConnectClient` lifetimes across activity recreation. One worker consumes UTF-8 events through `mobile_jni.c`. Each returned string is freed. The engine is expected to emit an initial state, serialize disconnect before a subsequent open and supply the desktop comparison format of four uppercase hexadecimal groups. A refusal, invalid event or inaccessible vault fails closed. No mutation is replayed.
- The engine profile and vault live in the app’s private no-backup directory. `EncryptedVault` seals opaque values with AES-256-GCM and a non-exportable Android Keystore key. A store acknowledgment follows atomic replacement or deletion. Unreadable state never silently becomes a new enrollment. Android backup and device transfer are excluded.
- `LaunchRequest` performs one direct native GET to `http://127.0.0.1:<port>/phone/` with `X-Elevenex-Launch`, no proxy and no redirects. Both clients append `ElevenexPhone/1 ElevenexConnect/1` to the WebView user agent. The mobile gateway must return HTTP 200, UTF-8 HTML (at most 2 MiB), applicable Set-Cookie headers and a restrictive CSP. Native code installs cookies and supplies the HTML once. The launch value never enters a URL, page, JavaScript interface or persistent WebView header.
- `Workspace` confines navigation and intercepted resources to this exact literal origin and port. A top-level GET to `/phone/machines` returns to Machines and disconnects. Popups, file and content URLs, downloads, TLS exceptions, HTTP auth, permission requests and service worker networking are disabled. The gateway must enforce same-origin, authenticated requests and a CSP covering scripts, WebSockets, frames, base URLs and forms. WebView cannot intercept all redirect hops or WebSocket requests. Cookies span ports, so opening waits for web storage cleanup and successful cookie deletion.
- `AttachmentPicker` uses Android’s system document picker for up to eight documents. Only readable document URIs from that result reach the original live, unlocked page. No persistent URI grants or storage, camera, microphone or LAN permissions are requested.

The launcher vector preserves the paths from `elevenex-logo.svg`. Light and dark values follow the project's design tokens. Local variable TTFs match desktop's pinned [Instrument Sans](https://github.com/Instrument/instrument-sans/tree/7fa22308a3d0c94ee2b3cd537a1196b65db34a3e/fonts/variable) and [Geist Mono](https://github.com/vercel/geist-font/tree/1d6dfdb6e58c0ddd841c1e24e59aef01ec3916e4/fonts/GeistMono/variable) sources. Both SIL Open Font Licenses ship under `app/src/main/assets/licenses/`.

## Offline verification

From `apps/android` with the SDK, JDK and caches configured, run these checks without a device or engine build.

```powershell
.\gradlew.bat --offline --no-daemon :app:check :app:lintRelease :app:compileDebugAndroidTestJavaWithJavac
.\app\src\checks\host\check.ps1 -Layoutlib 'C:\path\to\layoutlib'
```

The first command includes host policy, authenticated storage and navigation tests, plus Android compilation and lint. The Windows x64 script uses NDK Clang, JDK 21 and a local Android Layoutlib directory containing the framework `org.json` classes. It builds a host-only DLL under `artifacts/binding`, exercises JNI with `-Xcheck:jni`, verifies UTF-8, handle width, free/close, store acknowledgments and cancellation, and runs an ephemeral loopback HTTP test. Fixtures never go into the app.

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

`WorkspaceChecks` owns one production `Workspace` in the resumed activity. `WorkspaceFixture` listens only on guest `127.0.0.1` and models one remote lease. The trial requires a single native launch, CSP nonce propagation, a visible commit, document-authenticated device restore and open, a Desk badge updated by the event stream, Angular Desk and Machine screens, Android taps, a navigation save and interception of `/phone/machines`. It checks for cookies, Web Storage, unexpected proof headers and exposed JavaScript bridges, then detaches the view, clears site data and closes the listener. It never signs in or requests a grant.

The test owns the workspace callbacks. Real account approval, browser handoff, Connect transport, the Rust gateway and release installation need separate verification. Inspect both themes, large text, narrow landscape, keyboard and TalkBack focus, interrupted transitions, reduced motion, app lock and Recents separately.
