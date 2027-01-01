# Task browser WebAuthn

WebAuthn registration and explicit sign-in use the viewing desktop's native
authenticators. A main-owned authentication sheet (design-system `PasskeyAsk`)
names the exact requesting origin and asks before the device starts
authentication. Requests never authorize an agent to use a key.
The client and server may use different operating systems. For example, a Windows
viewer can use Windows Hello or a nearby phone while the page runs on a Mac
or Linux server. The server receives a WebAuthn result for its page. The client
keeps control of device discovery, user verification and the credential picker.
No raw Bluetooth, USB, fingerprint data or private key crosses the viewer link.

The remote browser must support the Chromium WebAuthn proxy extension.
Before opening any site, the host waits for a successful attachment. A browser
that rejects the relay is closed before the launcher tries the next candidate,
including the managed Chromium download when it is missing. If no candidate
can attach, the task browser reports a startup error. Losing the relay closes
that Chromium context to prevent authentication on the server. Reload to
start a new context. Losing just the viewer cancels the request and disables
forwarding until another viewer opts in.

## Boundaries and ownership

The task's sandboxed Chromium loads a fixed Manifest V3 extension with only
`webAuthenticationProxy`. It has no content scripts, host permissions, network
transport, external messaging or page bindings. Chromium validates secure
contexts, ancestor policy, RP IDs, focus and TLS before sending a ceremony to the
[proxy API](https://developer.chrome.com/docs/extensions/reference/api/webAuthenticationProxy).
This preserves native `PublicKeyCredential` objects and extension serialization;
no website API is replaced and no production virtual authenticator is created.

The host's [WebAuthnRelay](../apps/browser-host/src/chrome/webauthn.ts) owns
the extension worker and one pending request. It rejects requests until a
capable viewer opts in. State contains an opaque UUID, operation and
engine-supplied origin. Desktop main uses the private viewer's `webauthn`
command to read options or complete that request. Agents and the preload
bridge cannot call it. The host keeps no credential database or ceremony log.

The proxy API supplies an origin, not a tab ID. Admission requires a currently
presented tab at that origin; agent control is revoked for every same-origin tab.
The client independently checks for a visible, human-controlled tab at that
origin and binds its sheet to the presenting window, including detached windows.
Moving the page to another window cancels an active request. Chromium tracks
the actual initiating document and cancels its request on navigation. Cross-origin ancestor requests are
rejected, rather than manufacturing a different `crossOrigin` assertion.

`RemoteWebAuthn` owns the desktop task's in-flight ceremony and tombstones. It
validates identities and options, rejects remote origin-override extensions,
and calls the application-owned `WebAuthnBroker`. The broker handles one native
ceremony at a time; concurrent requests fail instead of queuing authentication.
Each request requires explicit consent in the sheet. A persistent, separate Electron
session holds native authenticator metadata, independent of website/agent
profiles. Public keys, assertions and options never enter Angular, MCP or saved
browser metadata; private keys remain with the authenticator.

The broker deliberately vouches for the engine-validated origin as a trusted
remote-desktop client. Its session-local HTTPS/HTTP protocol handler serves only
one fixed, inert document at the active ceremony URL. All other requests are
denied, as are navigation, popups, device permissions and subresources. No RP
page, cookies or scripts are downloaded into this session. Fixed main-owned code
uses Chromium's JSON option parsers and real `navigator.credentials` APIs, so
the local browser independently enforces RP binding and user verification. No
TLS errors, CSP, browser sandbox or origin checks are disabled. Allowed origins
are HTTPS and the explicit trustworthy HTTP development hosts `localhost`,
`*.localhost`, `127.0.0.1` and `[::1]`.

## Authentication sheet

The same inert document is the whole user interface: one modal child window
(a native sheet on macOS) that confirms, waits for the device, chooses among
discoverable accounts and explains failures. It replaces the earlier native
message boxes and the unstyled waiting window.

- `webauthn-prompt-document.ts` builds the document: fixed markup, the design
  tokens staged as `dist/browser/tokens.css`, and Instrument Sans inlined as a
  `data:` font from the renderer's bundled fonts, so the session still serves a
  single URL. Its CSP keeps `script-src 'none'`; styles use a per-ceremony nonce.
  Missing assets degrade the look, never authentication.
- Main injects one fixed controller with `executeJavaScript` (the only code in
  that document) and drives it with JSON views from `webauthn-prompt-view.ts`.
  Strings, including authenticator account names, are written with
  `textContent` and bounded. Choices come back as allow-listed strings.
- Before consent the sheet names the viewer’s available providers. Windows opens
  Windows Security. Mac and Linux viewers offer **Use phone** and a separate
  security key option. Provisioned Macs also support Touch ID. Registration that requires a platform authenticator on a
  key-only client shows an explanation and Close. Credential transport hints
  never exclude a method by themselves.
- Nothing calls `navigator.credentials` before approval. Proceeding choices are
  ignored for 500 ms after the sheet appears or regains focus, so input aimed at
  the page underneath cannot approve it. Cancel, Esc and closing the window abort
  the ceremony. The sheet uses one cancellation signal across retries and
  account selection. Cancel and Esc abort the local credential call directly.
  Main independently releases the sheet on cancellation, even when a closed
  renderer never returns a pending reply.
- A failed attempt shows the DOMException's meaning and keeps the consented
  request open for Try again; the two-minute ceremony timeout still applies.
  Results returned to the site keep their existing `NotAllowedError` mapping.

`node apps/desktop/test/webauthn-prompt-preview.cjs` renders every phase in
light and dark from the built app to ignored `artifacts/webauthn-prompt/`.

Aborting the website request, navigating its document, hiding the presented
origin, losing the viewer, switching task/scope, closing the window or timing
out cancels the ceremony. Late native responses are discarded. A result is
consumed before sending it to Chromium; uncertain transport outcomes are never
retried. Reconnecting creates no authentication prompts from old snapshots.
Each viewer sends its own platform availability over the private connection.
The client starts this bounded probe during connection setup and coalesces
concurrent probes for the same window. A negative result still allows phone
and roaming-key requests. Viewers that omit the opt-in cannot trigger local
authentication.

## Native capabilities and limits

The relying party controls attachment, allowed credentials and verification.
Transport hints such as `hybrid`, `ble`, `internal` and `usb` pass through to
the viewer's WebAuthn implementation. They do not grant Web Bluetooth access.
The OS decides which authenticators to offer.

| Viewing desktop | Available choices |
| --- | --- |
| Windows | Windows Hello (face, fingerprint or PIN), security keys and Windows-supported providers. [Windows 11 23H2 and later](https://learn.microsoft.com/en-us/windows/apps/develop/security/reference) support OS-level cross-device authentication. Choose a phone in Windows, scan its QR code when asked and verify on the phone. Keep Bluetooth and internet enabled on the PC and phone. |
| macOS | Phone QR, supported roaming keys and device-bound Touch ID in a provisioned build on a compatible Mac. |
| Linux | Phone QR with BlueZ and supported roaming keys accessible to the OS user. |

For a streamed page, **Use phone** opens a one-time QR code on the viewing
Mac or Linux desktop. Enable Bluetooth and internet on both devices, grant
Elevenex Bluetooth access on the viewer, scan with the phone's camera, then
confirm the site and approve on the phone. For example, when a Mac views a
Linux server, only the Mac needs a local Bluetooth adapter. A USB key remains
a separate choice. Electron's Chromium security-key path lacks PIN entry. Windows manages its own
native prompts. Conditional autofill, payment ceremonies and cross-origin
iframe requests are outside the forwarding contract.

Local tabs call native WebAuthn directly. Electron's Touch ID credentials
are isolated by persistent session. Each local task profile has its own set,
and the streamed browser uses the viewing computer's dedicated broker profile.
For discoverable credentials, the main process only presents account names
for a visible, human-controlled local main frame in a focused window. It
cancels selection on navigation, loss of ownership or disposal.

### Phone sign-in for streamed pages

The viewing desktop spawns `phone-auth/elevenex-phone-auth` only after a
human chooses **Use phone** for the displayed origin. An on-device-only
registration cannot select this route. Local Electron tabs continue to use
Electron's platform integrations. The helper uses
[WebAuthn hybrid transport](https://docs.rs/webauthn-authenticator-rs/latest/webauthn_authenticator_rs/cable/)
for one registration or assertion, with a new QR code per attempt. It keeps
Bluetooth discovery, the encrypted tunnel and the QR bitmap local. There is
no remembered pairing, raw Bluetooth forwarding or phone PIN input. The QR
is cleared as soon as the nearby advertisement is matched. The sheet stays
on **Phone detected** until the encrypted connection is established. Only
then does it ask for approval. Repeated wait notifications during setup
never trigger extra approval prompts. If setup fails, the sheet distinguishes
service connectivity from a failed handshake without exposing connection data.
Cancel, navigation, viewer loss and timeout terminate the helper. Closing
the desktop also ends the stdin lease. No QR or helper diagnostics go into logs or agent APIs.

The helper verifies HTTPS (or HTTP localhost), exact serialized origin,
domain boundaries including private public suffixes, credential lists, RP hash,
presence and user verification. It requests a discoverable credential on
creation and strips identifying attestation. ES256, Ed25519 and RS256 are
supported for registration. Advanced extensions such as PRF and largeBlob,
enterprise attestation and payment requests are outside this provider.
The phone supplies its own user verification. This does not enable Touch ID
on the viewing Mac or import existing iCloud credentials into Electron.

The standalone Rust manifest and lockfile live in `apps/desktop/phone-auth`.
Use `node scripts/desktop-phone.mjs --test` for the protocol tests and
`node scripts/desktop-phone.mjs` to stage the executable. Mac and Linux
development and packaging do this automatically. Linux builds require
pkg-config, Perl, Make and a C compiler. Cargo builds the locked OpenSSL and D-Bus sources. Linux runtime
requires a working BlueZ system service. macOS requires the app's Bluetooth
usage description. Windows keeps its native picker and ships no helper.
The build uses a private Cargo path override for the locked WebAuthn library.
Its two typed CTAP calls preserve the user handle and credential ID omitted
by the upstream high-level API. The source addition and MPL notice ship
beside the helper. No registry source or server engine is modified.

### Signing a Touch ID build

Use a Developer ID distribution profile for `app.elevenex.desktop` that
authorizes `<TEAM_ID>.app.elevenex.desktop.webauthn` or `<TEAM_ID>.*`.
Set the optional release secret `APPLE_DESKTOP_WEBAUTHN_PROFILE_BASE64`
to its base64 contents. For a signed local package, set
`ELEVENEX_DESKTOP_WEBAUTHN_PROFILE` to the profile path and `APPLE_TEAM_ID`
to the signing team before running `pnpm desktop:package`. This is a separate
profile from the screen capture helper's profile.

The build validates the team, app, distribution type, expiry and keychain
allowlist. It extends electron-builder's main app entitlements with one exact
group and the signing identifiers. Helpers keep their default entitlements.
The signed package metadata selects that group at startup. Builds without a
profile skip Touch ID. No runtime environment variable or remote machine can
choose a keychain group. See [Apple's profile requirements](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles)
and [Electron's authenticator configuration](https://www.electronjs.org/docs/latest/api/app#appconfigurewebauthnoptions-macos).

Synced macOS platform passkeys require a signed Associated Domains entitlement
and a matching association from every relying party. They also report the RP
domain as the origin. The broker leaves that provider disabled to preserve
exact origin binding for arbitrary sites.

Same-origin pages, same-origin frames and task-profile OAuth popup pages use ordinary WebAuthn.
Opening a site outside still uses a separate browser session; it does not transfer
the streamed page's authenticated state.

## Regression checks

The normal desktop suite includes `browser-webauthn.test.cjs` for validation,
stale replies, viewer cancellation and at-most-once completion.
[Browser host tests](../apps/browser-host/test/webauthn.test.ts) exercise
origin serialization, RP spoofing, navigation and viewer loss in Chromium.

After building both applications, run
`node apps/desktop/test/browser-webauthn-native.cjs` for native Electron + remote
Chromium registration, discoverable-account choice, signed platform and hybrid assertions, denied
consent, interruption during device presence, recovery and the failure phase. Only the test process installs a virtual
authenticator and clicks the real sheet after its input guard. It checks genuine returned credential objects, the original
origin, challenge, RP hash and assertion signature. It does not verify a physical
key, platform biometrics, packaged signing or another host OS. Per-run evidence
belongs under ignored `artifacts/`, not in this guide.
