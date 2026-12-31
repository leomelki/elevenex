# Elevenex for iPhone and iPad

Open **Elevenex.xcodeproj** and choose the shared **Elevenex** scheme. The display name is Elevenex and the default bundle ID is `app.elevenex.phone`. All commands below run from `apps/ios`. The project is self-contained and uses Apple frameworks. It needs no dependency installation, generated desktop assets, JavaScript build or machine to reach the first screen.

The deployment target is **iOS 18.4**. That is the first iOS release with the public [WebKit file panel delegate](https://developer.apple.com/documentation/webkit/wkuidelegate/webview%28_%3Arunopenpanelwith%3Ainitiatedbyframe%3Acompletionhandler%3A%29) and [open panel parameters](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/API/Cocoa/WKOpenPanelParameters.h). The app uses that API to offer Files for attachments and decline directory requests. Use [Xcode 16.3](https://developer.apple.com/documentation/Xcode-Release-Notes/xcode-16_3-release-notes) or newer with an iOS SDK and simulator runtime at or above the target.

## Run on a Mac

Use a disposable simulator. The unsigned commands pass `CODE_SIGNING_ALLOWED=NO` and require no development team. Use the same UDID for the test and launch steps.

```sh
xcodebuild -list -project Elevenex.xcodeproj
xcrun simctl list devices available
UDID='replace-with-an-installed-iPhone-simulator-UUID'
sh scripts/ios.sh build
sh scripts/ios.sh test "$UDID"
```

The build produces `artifacts/DerivedData/Build/Products/Debug-iphonesimulator/Elevenex.app`. To launch the app separately, boot the chosen simulator in Xcode and run the following.

```sh
xcrun simctl bootstatus "$UDID" -b
xcrun simctl install "$UDID" artifacts/DerivedData/Build/Products/Debug-iphonesimulator/Elevenex.app
xcrun simctl launch "$UDID" app.elevenex.phone
```

The scheme runs the portable XCTest suite and iOS-only tests for the directory, locked startup, local fonts, WebKit configuration, content rules and cookie isolation. A simulator build or a passing test run alone does not demonstrate a working device session.

## Connect a machine

1. Open Elevenex on a computer you trust and enable phone access. Enter its HTTPS address, for example `https://studio.example.com:8443`. You can give it a name on this device. Choose **Save and connect**.
2. On the machine’s page, enter the 8-digit pairing code and confirm the request on the computer. The native app never handles the code or approves a request.
3. Return to **Machines** from Desk or swipe down with two fingers. The leading-edge Back gesture uses WebKit history first. At the root it returns to Machines. A hardware keyboard supports ⌘[ for Back and ⇧⌘M for Machines. VoiceOver has Escape and a Show machines action. If the page stops responding, press and hold the Elevenex Home Screen icon and choose **Machines**.
4. Reopening the current machine keeps the live page, its history and unsent input. Selecting another machine closes that page. After a cold launch, the app opens the last successfully loaded machine at its root unless you returned to Machines. Session expiry, durable drafts and restoring an exact conversation after a new load belong to the host.
5. The shield on Machines opens **Privacy**. Enable **Lock Elevenex** to require [device authentication](https://developer.apple.com/documentation/localauthentication/lapolicy/deviceownerauthentication) after backgrounding or a cold launch. A device passcode is needed. A separate opaque window hides the app and its sheets during interruptions even with the lock off.

A machine’s menu can rename it, clear its local web data, or remove both the data and address. For a stalled page, use **Reload workspace** on the current machine. This preserves the website profile but can discard unsaved changes. Clearing a machine closes its live page and can discard local drafts. To change an address, add a new machine. Profiles never move between origins. Removing local data cannot revoke access on the computer. Use the computer’s own access controls for that.

## Host contract and data boundaries

- Use an ASCII DNS name, ordinary four-octet IPv4 address or bracketed hexadecimal IPv6 address. Ports are decimal 1–65535 and default to 443. Only an optional trailing slash follows the authority. Credentials, codes, paths, query strings, fragments, ambiguous numeric addresses and invalid hosts are rejected before saving.
- Serve the phone workspace as HTML from `GET /` with a certificate trusted by iOS for that host. Keep assets, API calls and secure sockets on the same host and effective port. Keep the gateway’s own CSP, session checks, CSRF defenses, upload limits and authorization in place. The normal user agent gains `ElevenexPhone/1` for UX discovery only.
- Desk can request the native picker through a real top-level same-origin GET navigation to exactly `/phone/machines`. The delegate cancels it before it changes the document. Use a normal same-window link or location navigation. A History API update, fragment, popup or child frame cannot open native controls.
- `Elevenex/Core` contains address, navigation, connection, storage and lock rules. `Elevenex/Web` checks actions, redirects and responses, installs a WebKit content rule list before loading, and delegates certificate validation to iOS. [App Transport Security](https://developer.apple.com/documentation/BundleResources/Information-Property-List/NSAppTransportSecurity) uses its defaults. There is no JavaScript bridge, custom URL scheme, certificate override or local file navigation. Explicit external HTTPS links from the main frame require confirmation and open outside the app.
- A network change can retry the initial GET after a failed opening. A loaded workspace handles its own live reconnection. Native recovery never replays prompts, decisions or forms. If connection fails, check the computer, VPN or Wi-Fi, host name and certificate. Correct certificate problems on the host. **Choose machine** stays available during loading and on failure.
- `Elevenex/Machines` owns one active workspace. A protected, backup-excluded file holds up to 64 names, origins and profile UUIDs, a resume ID and the lock preference. Invalid state fails closed. Each machine has a separate persistent [WebKit data store](https://developer.apple.com/documentation/webkit/wkwebsitedatastore), including machines on different ports. Only WebKit manages site cookies and storage. The app keeps no native copy of page content, shared secrets or history.
- File inputs use system-selected temporary imports. The native client requests no camera, microphone, photo library, motion or location access. `Info.plist` describes Face ID and local connectivity. [Local network prompts](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy) depend on the platform and traffic path. `PrivacyInfo.xcprivacy` declares no tracking, vendor data collection or required-reason API use by this client. The chosen machine receives the actions, text and files you send.
- `Elevenex/Views` uses Dynamic Type, system symbols and the supplied surface, ink, teal, spacing and motion tokens. The home icon is the repository’s traced Elevenex mark on opaque charcoal. The local TrueType faces are static instances of the supplied Instrument Sans (400 and 600) and Geist Mono (400) fonts. Both SIL Open Font Licenses ship alongside them.

## Offline checks on Windows or macOS

Run `sh -n scripts/ios.sh` in WSL or on macOS to check the launcher without Xcode. Git checks it out with LF even on Windows. If an older checkout still has CRLF, save the script with LF before running it.

With Python 3.10+ and its standard library, run `python scripts/check.py` (or `python3 scripts/check.py`). It traces the OpenStep project graph from its root through the build phases, target dependency, shared scheme and files. It also checks the plists, icon and font registration.

With Swift 6.1+ on macOS or Linux (including WSL on Windows), run `swift test --scratch-path artifacts/core-tests`. The package manifest builds only the platform-independent sources used by the app. In a POSIX shell you can also check Swift syntax and formatting without linking UIKit.

```sh
swiftc -frontend -parse -swift-version 5 -target arm64-apple-ios18.4 Elevenex/*.swift Elevenex/*/*.swift Tests/*/*.swift
swift-format lint --strict --recursive Elevenex Tests Package.swift
plutil -lint -- Elevenex.xcodeproj/project.pbxproj Elevenex/Info.plist Elevenex/PrivacyInfo.xcprivacy
```

These checks cannot type-check the iOS frameworks, compile the asset catalog, run the hosted tests, launch a simulator or establish a real pairing. Those require a Mac and the appropriate runtime or device.

## Device and distribution

Use the developer’s own team and installed signing assets in Xcode for a device. For a Release archive supply a private `.xcconfig` outside this checkout with that developer’s signing settings. The command writes a dated `.xcarchive` under `artifacts/`. It never requests provisioning updates, exports an IPA or uploads anything.

```sh
sh scripts/ios.sh archive "$HOME/Signing/Elevenex.xcconfig"
```

Before distribution, test on a real phone with a trusted machine. Check pairing and refusal, switching and clearing two machines, expiry, offline return with a draft, redirects and certificate errors, attachment selection and cancellation, the app switcher with a sheet open, biometric cancellation and passcode fallback. Exercise both themes, large text, narrow landscape, keyboard entry, pinch zoom, VoiceOver and Reduce Motion.

A store submission still needs current SDK and signing checks, reviewer access to a working host, privacy and export review for the actual service, screenshots, metadata and assessment against the [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/), including minimum functionality. The archive path makes no claim of store acceptance.
