# Pair a phone with an Elevenex workspace

Phone access is **off at startup**. Choosing a machine, signing in to Connect,
saving settings or installing the phone app never starts a listener. Pairing
uses one running desktop window and the machine that window already has open.
It works with this computer or a connected SSH or Connect machine. It does
not enroll a Connect device, change a firewall, set up a forward, or share
the engine's port.

**Pair only a phone you control.** The phone can see the workspace, including
conversations, code, task pages and terminal output. It can act as you, including
writing files, running commands and agents, using Git, and controlling apps.
A shell or agent may have access beyond a task checkout. Treat pairing as
granting access to your personal workspace across repositories.

## Install Elevenex on your phone

Use a signed Elevenex app from a trusted distribution channel. For development
or an owner-managed installation, follow the platform guide.

- [iPhone and iPad](../apps/ios/README.md#device-and-distribution) require iOS or
  iPadOS 18.4 or later. Use the Elevenex scheme in Xcode on a Mac with your
  own signing team for a device.
- [Android](../apps/android/README.md#build-locally) requires Android 11 or later
  and a current system WebView. Use a signed APK for a test device. The
  unsigned release bundle requires a separate signing and distribution step.

The apps open **Machines** without a connection. The desktop supplies the
workspace after you connect. Use a desktop build that includes the phone
workspace in `apps/desktop/phone` alongside `renderer`. Installing the native
app alone cannot add the missing host assets to an older desktop.

## Get a trusted private address

Use the computer **running the desktop**, even when you work on an SSH or
Connect machine. Keep it awake and reachable from the phone on the same
trusted LAN or private VPN. Reserve the entire hostname for Elevenex,
including other ports. Cookies can span ports. Keep other sites, untrusted
content, service workers, analytics and public tunnels off this host.

**If you have no certificate yet**, ask your network administrator for a
dedicated name in private DNS and an HTTPS server certificate for that name.
If you manage a domain, you can have your existing certificate provider
validate domain control through DNS while the name resolves privately to
the desktop. The phone must trust the chain under its normal system policy.
Android requires a system trust anchor. The desktop cannot determine what
your phone trusts. Elevenex never orders a certificate, changes a trust store
or bypasses a certificate warning.

**Already using a private VPN?** If it provides machine DNS and trusted HTTPS
certificates, use the exact name and local PEM files for this computer. Choose
**Direct connection** and select only the VPN adapter. For example, with
`desk.example.test` resolving to the adapter’s private `fd01::a` on your phone,
the default phone address is `https://desk.example.test:7443`. Replace both
example values. Restrict VPN access to your devices. If your VPN gives you
an IPv4 address in `100.64.0.0/10`, look for its unique-local IPv6 address
(`fc` or `fd` prefix) and make sure the phone uses that address for the name.
Otherwise use a suitable [existing private proxy](#behind-an-existing-private-reverse-proxy).
Leave Wi-Fi, Ethernet and public sharing off the route if you only intend VPN access.

**Already running a dedicated private HTTPS site?** A trusted reverse proxy
on this computer can expose the phone workspace at that address while
Elevenex listens only on loopback. The proxy must forward the whole site,
including secure sockets. You still need a local certificate and key for
the verified HTTPS connection from the proxy to Elevenex.

For either route, prepare two local files outside projects, the application
bundle and web roots. Keep them there for subsequent pairings.

- The PEM certificate chain (up to 128 KiB) starts with the current server
  certificate, followed by its intermediates. It must include the exact DNS
  name or private IP in its subject alternative names. A wildcard or common
  name alone won’t work. Setup shows up to 128 distinct eligible names or
  addresses. Administrators can specify another exact name in the profile.
- The matching unencrypted PEM key (up to 32 KiB) must be private to the
  desktop account. Use mode `0600` on Unix or a private ACL on Windows.
  Never send it to the phone or paste it into a form.

## Set up the desktop

1. Open a machine in an ordinary workspace window. Choose **File → Pair Phone…**
   or **Pair Phone…** in the tray. The shortcut is **Ctrl+Alt+P** or
   **Command+Option+P**. Review, editor, app and browser windows cannot
   authorize phone access.
2. On first use, select **Choose chain…**, then **Choose key…** in the setup
   sheet. Each opens the system file picker. **How do I get a trusted address?**
   explains the options. The desktop checks the dates, name and key match.
3. Choose the certified name or private IP and a route. With one eligible
   name and one private interface the sheet fills them in. With multiple
   adapters, check their numeric addresses. Choose **Refresh** after connecting
   to a VPN.
   - **Direct connection** uses one private interface. The listening port
     must match the phone address, initially `7443`. For a literal IP the
     interface must match. For DNS check where it resolves **on your phone**.
   - **Private proxy** uses the site’s port (initially `443`) for the phone
     and an independent local HTTPS port (initially `7443`) on `127.0.0.1`
     or `::1`. Only the proxy uses the loopback address.
4. Check **Phone address**, including any port, then choose **Save settings**.
   This atomically saves the address, listener and file paths in the desktop
   profile. It does not copy the files or turn on access. You can still
   cancel at the independent **Start pairing** question.

**Cancel** or Escape in setup leaves the profile unchanged. Cancelling a file
picker returns to setup. For a valid configuration, **Pair Phone…** goes
straight to the start question. Choose **Change settings…** there and
**Replace settings** only after reviewing the new values. Invalid settings
or an offline interface bring setup back with an explanation.
Cancel to preserve the administrator’s file. A new pairing rereads the files.

## Pair, use and revoke

1. In the native start question, check the named machine, destination,
   listener and phone address. Choose **Start pairing** only if you control
   this site and want to grant access. **Cancel** is the default.
2. In **Machines** on iOS or Android, enter that exact HTTPS address and
   choose **Save and connect**. If it is already saved, open that machine.
   Enter the eight digits shown by the desktop on the workspace page.
   The invitation expires in two minutes or after five incorrect guesses.
   It is consumed before the desktop asks for confirmation.
3. Within 95 seconds, check that **you** just entered the code and choose
   **Allow access** on the desktop. The phone supplied its display name.
   A matching name is not proof of identity. Deny any unexpected request.
   Dismissal, expiry or a lost request cannot be approved later.
4. Use **File → Stop Phone Access and Revoke…**, the same tray item, or
   **Ctrl+Alt+Shift+P** / **Command+Option+Shift+P**, then **Stop and revoke**.
   Stop the current pairing before pairing another phone. Signing out on the
   phone also revokes access. A new pairing reads the settings and certificate
   again.

One phone is authorized at a time for at most eight hours and never past
certificate expiry. Closing or reloading the owning desktop window, losing
its engine generation, switching machines, or quitting also ends access.
Reopening a phone document rotates its two-hour workspace lease and closes
the previous document's streams. A reload keeps terminals opened by this
pairing. Revocation asks the original engine to end those terminals, which
is best effort after a lost connection. It does not undo submitted work,
stop all agents or apps, terminate unrelated shells, erase drafts or remove
copies of data the phone already has. Check the machine after any loss or
unexpected access.

## Check a setup or fix a failure

- **Certificate or key rejected** — Check the server certificate comes first,
  the name is exact, both files are current and readable, and the key is
  unencrypted and belongs to that certificate. Renew expired certificates
  through the original provider. If the phone warns about trust, stop and
  fix the certificate or chain.
- **Interface missing** — Connect the VPN or private network and refresh.
  Public IPs, wildcard binds, carrier-grade shared IPv4 and link-local
  addresses are excluded, as are IPs shared by two adapters. Check DNS and
  the route from the phone. An
  address like `127.0.0.1` on the phone points back to the phone.
- **Cannot save or start** — Use a writable profile outside checkouts.
  Cancel and reopen setup if the settings changed elsewhere. A busy or
  restricted port needs a free port, preferably above 1023. A missing phone
  workspace requires a desktop build that includes it.
- **Cannot reach the machine** — Check the phone’s local network permission,
  device access rules, private DNS and port. For a proxy, check the upstream
  certificate name, Host forwarding, WSS and unbuffered event streams.
  Starting Elevenex does not configure DNS, a firewall or a proxy.
- **Verify before relying on it** — On a machine and phone you control, check
  that saving then cancelling leaves access off. When you intend to pair,
  verify the address on both devices, deny the first request and confirm
  it never opens a workspace. Start a fresh pairing, confirm on the desktop
  and check that revoking it blocks a new workspace request. Verify the
  actual iOS and Android builds and intended network separately.

## Administrator configuration

Administrators can still supply `phone-host.json` in the
[desktop profile](../apps/desktop/README.md#data-locations) of the build
in use. The normal packaged profile is `Elevenex Desktop` in the OS
application-data directory. Development uses `Elevenex Desktop Development`.
Use a regular JSON file up to 16 KiB with absolute local paths. On Windows,
forward slashes work in JSON. The setup sheet refuses to write inside a Git
checkout or replace a linked file.

For a direct private connection, adapt this example to the interface and
certificate of the **desktop** running the gateway, even when the workspace
uses a remote engine.

```json
{
  "origin": "https://phone.example.test:7443",
  "listen": "192.168.10.8",
  "certificate": "/home/ada/.config/elevenex/phone-chain.pem",
  "privateKey": "/home/ada/.config/elevenex/phone-key.pem"
}
```

`origin` is the canonical HTTPS origin the phone opens, with a non-default
port when needed. Omit the trailing slash, path, user information, query and
fragment. `listen` defaults to `127.0.0.1`. Set it to one numeric loopback,
RFC 1918 IPv4 or unique-local IPv6 interface. Wildcard binds, public IPs and
DNS names as bind addresses are rejected. The port defaults to the origin
port (443 if omitted). Restrict network reachability separately. An address
in a private range alone does not authenticate anyone.

### Behind an existing private reverse proxy

Use a trusted proxy on the same desktop. Keep the listener on loopback and
use a separate unprivileged upstream port. Both hops use TLS. There is no
plaintext fallback, even on loopback.

```json
{
  "origin": "https://phone.example.test",
  "listen": "127.0.0.1",
  "port": 7443,
  "certificate": "C:/Users/Ada/Private/phone-chain.pem",
  "privateKey": "C:/Users/Ada/Private/phone-key.pem"
}
```

- Send the entire dedicated site, including `/` and `/phone/`, to
  `https://127.0.0.1:7443`. Use the public hostname as upstream TLS server
  name and verify its certificate against the appropriate CA. Keep the proxy
  private. No other service may claim this origin when Elevenex stops.
- Preserve the exact public `Host` including a non-default port, browser
  `Origin`, cookies, path and query, `X-Elevenex-Phone`, `Last-Event-ID`,
  `Accept` and WebSocket upgrade. Never manufacture an Origin or trust a
  forwarded host. Use HTTP/1.1 upstream with a known Content-Length for JSON.
  Do not pipeline requests, compress request bodies, cache, redirect or retry
  them. Allow at least 12 MiB uploads and 200 seconds for a response.
- Pass each event stream through without buffering. Forward WSS upgrades and
  close frames. Disable body, URL and credential logging, including debug
  logs. The proxy terminates TLS, so it can observe and change everything,
  including the code, session and documents.

## Host contract and trust boundaries

The native File and tray commands require a trusted workspace main frame
and a current machine scope. Setup uses a separate sandboxed, network-denied
document with no preload. Only main opens native pickers, reads the PEMs
and saves settings. The sheet receives eligible names and interfaces,
expiry and match status. Neither file paths nor PEM bytes go to a renderer.
The host starts only after a separate native decision. A second native
decision controls enrollment. Reload, disconnect and window closure retire
pending setup work along with the owning scope.

The shell and APIs share one HTTPS origin. Only the bundled index gets HTML
and a fresh Angular style nonce replacing `__ELEVENEX_PHONE_NONCE__`. There
is no injected configuration. The host checks real paths and types, refuses
missing assets and gives extensionless routes the shell. Its CSP permits
connections only to the same origin and its WSS equivalent. No CORS, third-party
scripts, embedding or desktop preload. The desktop's own CSP, `app://` origin,
sender checks and engine authentication are independent and unchanged.

HTTP calls use `credentials: 'same-origin'`, `cache: 'no-store'`,
`redirect: 'error'`, `X-Elevenex-Phone: 1` and JSON for bodies. Exact Host
is mandatory. Writes and WebSocket handshakes require exact Origin. Browser
GETs may omit Origin but still need the custom header for APIs. Foreign
origins, cross-site fetch metadata, alternate credentials, duplicate headers,
unexpected methods and noncanonical paths are refused. Do not put codes,
cookies or keys in a URL.

| Request | Successful reply |
| --- | --- |
| `POST /phone/pair` with `{code,name}` | 204 and `__Host-elevenex-phone`, Secure, HttpOnly, SameSite=Strict, Path=/ |
| `POST /phone/open` with `{}` | `{scope,machineId,name}` with a fresh BackendScope and a stable opaque ID derived from the verified engine database UUID |
| `POST /phone/{scope.id}/close` with `{}` | 204, releases this document only |
| `POST /phone/logout` with `{}` | 204, clears the cookie, revokes the grant and retires the listener |

Prefix the [portable client paths](backend-client-architecture.md) with
`/phone/{scope.id}`. The gateway maps just the defined methods, paths and
query fields to `/api/client/v1/` through a dedicated `BackendClient` and
`DesktopClientSessions`. The latter obtains and renews a workspace credential
inside desktop main. The selected engine enforces its original role and resource
checks. The host passes only the required fields, never a caller-selected
destination or credentials. SSE uses `Accept: text/event-stream` with the
last applied event ID on resume. A checked finish receipt retires the matching
desktop task browser.

The same prefix applies to these **additional named adapters**, with the
engine wire shapes. Only main adds the engine or tunnel headers. In this table,
`T` means `/api/desktop-workspace/tasks/{task}` and `B` means
`/api/desktop-browser/runtime/tasks/{task}`.

| Resource | Contract |
| --- | --- |
| Files | GET `/api/code-workspaces/{task}` for the checkout identity. POST to its `stat`, `read`, `directory`, `write`, `mkdir`, `rename`, `delete`, `filenames`, `search`, `search-page`, `search-cancel` or `changes` operation. Include `identity`, use slash-rooted task paths and base64 file contents. Write with the read revision or explicit null to create. No external link grants or native transfers. |
| Artefacts | GET `T/artefacts`, `T/artefacts/{id}` or `T/artefacts/{id}/versions`. Use `after` on lists and `revision` on documents. A document is validated JSON with `artefact`, `content` and optional `bundle`. Never insert its markup as trusted HTML. |
| Terminals | GET or POST `T/terminals`. Creation accepts optional `size`, `integration` and project `script`. Main owns the lifetime UUID. POST typed actions with generation or DELETE `T/terminals/{id}`. GET `…/{id}/context?generation=…`. WSS `…/{id}/view?after=0&generation=…` carries binary frames and typed receipts, input, focus and resize. |
| Apps | GET `T/apps` or `T/apps/{id}/output?after=…`. POST `{type}` to `T/apps/{id}` for allow, decline, stop, again or help. WSS `T/apps/{id}/view` carries pictures, status, painted-frame acknowledgements and scene-bound input. |
| Task browser | GET `B/initial`, WSS `B/stream` for state, command, layout, input, frame, video and cancel. This is the engine's browser viewer, separate from a local Electron guest. Viewer takeover closes with 4001 (`taken`). No jobs, native file dialogs, OS browser launch, authenticator or agent channel. |

WSS uses the same host-only cookie and exact browser Origin, with no custom
subprotocol or URL token. No endpoint exposes general HTTP, IPC, shell launch
profiles, terminal-owner control, forwarding, machine selection, Connect
account operations, agent MCP or the browser jobs channel. Viewers retain
their own acknowledgements and flow control. The gateway pauses blocked
senders, bounds queued frames, closes stalled peers and never replays input.

Lifecycle bodies are capped at 1 KiB, ordinary requests at 2 MiB and editor
writes at 12 MiB JSON for at most 8 MiB of file data. The host allows 24 MiB
of concurrent request bodies and reserves up to 48 MiB for native replies
that require full parsing. Portable JSON replies stream with a 28 MiB cap
after decompression. Workspace and chat events are
limited to 2 and 4 MiB per frame. A document permits up to eight live
streams or viewers combined. JSON requests expire after 190 seconds, SSE
after 16 minutes and WSS after one hour. Reconcile state before continuing.

Failures use bounded `{code,message}` JSON. A 401 means pair again.
Only `409 stale-scope` requests a new document. Other 409 codes, such as
`file-conflict` or `stale-plan`, belong to the operation. A 503 indicates
the machine or transport could not supply an answer. After interruption a
mutation may have succeeded. Check its delivery ID, request ID, revision or
current state. Never resubmit it automatically.

## Disposable trial

With the locked pnpm workspace installed and the Rust crates cached, run
`pnpm desktop:build` first to compile the shared packages, including
`packages/artefact-preview`. Run `node scripts/phone-host-test.mjs` from
the repository root. It uses the installed Node, TypeScript, Git and Rust
tools, builds the desktop main and browser host, runs
`node --test apps/desktop/test/phone-host.test.cjs`,
then builds the server's API test with Cargo offline. Put the toolchain's
native linker on PATH. With a Windows gnullvm toolchain you can also set
`ELEVENEX_LLVM_MINGW` to the directory containing llvm-mingw's `bin` folder.

The trial uses a fresh loopback-only certificate, private profile, temporary
repository, real engine, portable client, tasks, chat and workspace streams,
Desk, file conflicts, local Git review and commit, a saved artefact, terminal
input, app frames and browser takeover. It connects to that same engine
through the SSH and Connect bridge and desktop transport over private process
pipes. It checks machine identity across both paths and shell cleanup on a
scope change. The agent is Echo and the app helper is scripted. The real
browser host uses a blank tab. The trial needs no personal account, Chromium
download, published endpoint or physical phone.

After `pnpm desktop:build` and a development engine build, run the
[Electron smoke test](../apps/desktop/README.md#backend-client) with
`--phone`. It drives the actual File menu and setup sheet with disposable
picker results and simulated native decisions. It checks cancellation, reloads,
key mismatch, saving without starting, changing settings, port conflicts,
denial, enrollment and recovery.
It also uses an isolated Chromium session pinned to one test certificate,
a WSS terminal and cleanup on revocation. It reports whether the production
phone shell or a minimal nonce fixture was available. Verify the packaged app,
phone OS behavior, external SSH and Connect sessions and network deployment
separately.
