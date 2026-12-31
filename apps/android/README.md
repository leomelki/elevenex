# Elevenex for Android

Open **`apps/android`** as an Android Studio project. The launcher is **Elevenex** (`app.elevenex.phone`). It supports Android 11 and later, with an enabled, current system WebView. The machine picker works without a network or a configured computer. There is no dependency on another checkout, a desktop build, a JavaScript toolchain or an app runtime library.

## Build locally

Use a JDK, preferably 21. Java sources target 17. The project pins [Android Gradle Plugin 9.5.3](https://dl.google.com/dl/android/maven2/com/android/tools/build/gradle/9.5.3/gradle-9.5.3.pom) and the [Gradle 9.9.4 wrapper](https://docs.gradle.org/9.9.4/userguide/gradle_wrapper.html), including the distribution SHA-256. See Google's [AGP compatibility table](https://developer.android.com/build/releases/agp-9-5-0-release-notes) and [Gradle's JVM matrix](https://docs.gradle.org/9.9.4/userguide/compatibility.html). Use an Android Studio version that supports AGP 9.5 and select the wrapper and matching Gradle JDK.

In an SDK you have licensed, install **Android SDK Platform 37.0** (`platforms;android-37.0`), **Build Tools 36.0.0** and stable **Platform Tools**. Use Studio's SDK Manager or the [Android CLI](https://developer.android.com/tools/agents/android-cli/commands/sdk). Review any license prompts yourself. Set `ANDROID_HOME` to the SDK root or use Studio's ignored `local.properties`. The first build needs access to Gradle's distribution service, Google Maven and Maven Central. Subsequent builds can use `--offline` once the artifacts are cached.

From this directory, in a PowerShell session with `JAVA_HOME` pointing to the JDK and `ANDROID_HOME` pointing to the SDK, run

```powershell
$env:ANDROID_USER_HOME = Join-Path $PWD '.android'
.\gradlew.bat --no-daemon :app:check :app:lintRelease :app:assembleDebug :app:assembleDebugAndroidTest :app:bundleRelease
```

On macOS or Linux with the same prerequisites, run

```sh
ANDROID_USER_HOME="$PWD/.android" sh ./gradlew --no-daemon \
  :app:check :app:lintRelease :app:assembleDebug :app:assembleDebugAndroidTest :app:bundleRelease
```

The commands isolate the automatic development key under the ignored `.android/` directory. They do not connect to a device. Choose individual tasks as needed.

Git checks out `gradlew` with LF and `gradlew.bat` with CRLF. If an older Windows checkout gives a shell syntax error in WSL, save only `gradlew` with LF and check it with `sh -n ./gradlew`.

| Task | Result |
| --- | --- |
| `:app:assembleDebug` | `app/build/outputs/apk/debug/app-debug.apk` for local development |
| `:app:bundleRelease` | `app/build/outputs/bundle/release/app-release.aab` with no signing configuration |
| `:app:assembleDebugAndroidTest` | `app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk` |
| `:app:checkPolicies` | Runs the Java trust and navigation checks directly on the build JDK |
| `:app:check :app:lintRelease` | Includes policy checks and Android lint for both build types |

Keep keys, SDK paths, IDE settings, build products and local evidence out of source control. The unsigned bundle is for a subsequent owner-controlled release process. Store submission requires the owner's signing and Play Console setup, version management, privacy and data safety disclosures, device testing and review. A bundle is not directly installable.

## Connect a machine

1. On the computer, start Elevenex phone access. Keep the computer awake and reachable over the network or VPN.
2. On the phone, enter the HTTPS address of that trusted machine, such as `https://studio.example:8443`. Use a DNS name in ASCII, standard dotted IPv4 or a bracketed IPv6 literal. Include any nondefault port. Credentials, paths other than `/`, fragments and query strings are rejected. The certificate must match the host and chain to a system trust anchor on Android.
3. Choose **Save and connect**. The host serves the workspace and pairing at `/`. When prompted, use the 8-digit code and confirm the phone on the computer. The native app never requests the code, imports an engine key or constructs a session token.
4. On Android 17 and later, a machine on the LAN may require [local network access](https://developer.android.com/privacy-and-security/local-network-permission). Choose **Allow local network access** on the connection error page to request the system permission. A public HTTPS host needs no such prompt.

The native picker saves up to 12 normalized origins. Back uses the web history, then opens Machines. A direct, top-level, same-origin GET to exactly `/phone/machines` opens Machines too. Use **Ctrl+M** on a hardware keyboard or the **Machines** launcher shortcut if the workspace is unresponsive. While offline, the workspace keeps its page and exposes a native way back. A failed load offers retry, address editing and machine selection. A network recovery may retry the root GET once. Native code never resubmits a form or replays work.

Reopening the current live workspace preserves the WebView and its history. After process loss, an open workspace returns through the saved origin's root and the site's session. A deliberate return to Machines stays there. Private page URLs, form contents and navigation history are excluded from Android saved state.

**One site can stay signed in at a time.** Platform WebView cookies can span ports. A change of origin asks first, closes the old page, clears its web storage and cache and waits for cookie removal. Remaining addresses stay available. Switching can discard local drafts and require pairing again. Removing an inactive entry forgets only its address. Removing the active entry also clears site data.

## Native boundaries

- `MainActivity`, `PhoneWindow` and `PhonePage` own navigation, insets, the keyboard and accessible native controls. `DeviceLock` uses Android's system prompt with a strong biometric or device credential. The shield button opens **Privacy**. Pausing hides content, and secure windows protect screenshots and Recents. When lock is enabled, returning from an external app or document picker requires verification.
- **Clear private data** asks Android to erase this app's storage, settings, sessions and grants and close the app. It has no effect on work on the computer. Revoke a paired phone on that computer as well if it should lose access.
- `MachineOrigin` validates the scheme, exact host and effective port. `MachineStore` owns the private address list and return preference. A pending cleanup blocks opening another origin even after a restart. `NetworkWatch` observes the default network only during the activity's started lifetime.
- `Workspace` uses Android System WebView. The normal user agent gains the token `ElevenexPhone/1` for interface discovery only. It conveys no authority. JavaScript and DOM storage support the trusted web app. There is no native JavaScript interface. Local URLs, mixed content, cross-origin navigations, popups, TLS exceptions, client certificates, HTTP authentication, downloads and page permission requests are denied. A deliberate, same-frame external HTTPS link can open outside the app after confirmation. Use ordinary same-frame links for this handoff.
- The HTTPS gateway must authenticate requests, enforce same-origin policy and serve a restrictive CSP covering scripts, connections, frames, base URLs and forms. Keep code, previews and terminal data inert or isolated. [WebView request interception](https://developer.android.com/reference/android/webkit/WebViewClient#shouldInterceptRequest(android.webkit.WebView,%20android.webkit.WebResourceRequest)) cannot inspect every redirect hop, WebSocket or browser-internal URL. Keep the host dedicated to trusted Elevenex content.
- `AttachmentPicker` uses the system document picker for up to eight documents. Only readable document URIs from that result reach the original live page. No storage, camera or microphone permission is requested. The app does not take persistent URI grants.

The launcher vector preserves the paths from `elevenex-logo.svg`. Light and dark values follow the project's design tokens. Local variable TTFs match desktop's pinned [Instrument Sans](https://github.com/Instrument/instrument-sans/tree/7fa22308a3d0c94ee2b3cd537a1196b65db34a3e/fonts/variable) and [Geist Mono](https://github.com/vercel/geist-font/tree/1d6dfdb6e58c0ddd841c1e24e59aef01ec3916e4/fonts/GeistMono/variable) sources. Both SIL Open Font Licenses ship under `app/src/main/assets/licenses/`.

## Device checks

On an authorized, clean Android test installation, install both debug APKs from the same build. The platform instrumentation runner needs no external test framework. To run it on a chosen test target, use

```sh
adb -s "$TEST_SERIAL" shell am instrument -w -r app.elevenex.phone.test/app.elevenex.phone.PhoneChecks
```

Use `-w` to wait for completion and `-r` for raw output so API 37 prints the numeric result. Look for the pass summary and `INSTRUMENTATION_CODE: -1`. The runner checks first launch, untrusted intent data, form validation, pause shielding, Privacy, the site-switch barrier, document picker flags and a real system WebView's configuration. It does not open a workspace.

Before distribution, test with a real trusted machine. Exercise pairing, expired sessions, denial of a bad certificate, a blocked redirect, an explicit HTTPS link, file selection and cancellation, Back through a task, screen rotation, network loss and return, locking with a device credential and biometrics, switching and private-data removal. Check TalkBack, hardware and software keyboards, large text, narrow landscape, both themes, reduced motion and Recents. Test the oldest supported Android version and Android 17's local network permission flow.
