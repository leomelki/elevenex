# Elevenex on a phone

[Start with Elevenex Connect](phone-start.md) to open a shared machine,
work across projects and recover a draft. The native apps use Connect only.
[Private HTTPS pairing](phone-host.md) is optional for web browsers.

The [Angular phone client](../apps/renderer/src/app/phone) runs in the native
WebView or on the desktop's HTTPS origin. The selected computer owns projects,
task checkouts and agent processes. Each chat link identifies a task and session.

## Try it locally

Run from the repository root after [desktop setup](../apps/desktop/README.md#run).
Native builds also need [platform tools and cached dependencies](phone-build.md).

| Command | Result |
| --- | --- |
| `pnpm phone:preview` or `pnpm desktop:preview` | [Try the workspace without an account](phone-start.md#try-it-without-an-account) on loopback. |
| `pnpm phone:android` | Unsigned release APK and App Bundle. [Build and install a debug APK separately](../apps/android/README.md#install-a-debug-build). |
| `pnpm phone:ios` | On macOS with Xcode, build an unsigned simulator app and Rust libraries. [A physical device requires a signed build](../apps/ios/README.md#build-the-native-app). |
| `node scripts/phone-connect-test.mjs` | [Exercise the production client and mobile controller](phone-trial.md#connect-through-the-mobile-controller) with a local relay fixture and disposable engine. |
| `pnpm phone:test` | Type-check the phone entry and run focused Angular specs. |
| `pnpm phone:build` | Build web assets in `apps/desktop/phone` for native embedding and the desktop HTTPS host. |
| `pnpm desktop:build` | Build both desktop and phone entries. |
| `pnpm desktop:test` | Run desktop and Angular suites, including the browser gateway tests. |
| `node scripts/phone-client-test.mjs` | [Test optional browser pairing](phone-trial.md#optional-https-browser-pairing) over loopback HTTPS and WSS. |

The [preview fixture](../apps/renderer/preview/phone) supplies sample HTTP
and event streams. For the separate [browser pairing preview](http://127.0.0.1:4310/phone?pair=1),
use eight invented digits.

With that preview running, capture a fresh directory using the
[capture runner](../scripts/desktop-capture/README.md).

```sh
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-shell.mjs --url http://127.0.0.1:4310 --width 390 --height 844 --out artifacts/phone-shell
```

Open the gallery and check `verified` in `report.json`. The scenario exercises
the pairing and confirmation screens, picker discovery, touch, keyboard,
viewport changes, both themes, reduced motion and interrupted transitions,
focus, scroll, Back and Forward, live updates, decisions, drafts, conflicts,
lease replacement, an explicit send and browser disconnection. It simulates a software
keyboard by reducing the visual viewport. Use real devices for system
keyboards, browser gestures, native navigation, display cutouts and trust.

## Native Elevenex Connect

The [native controller](phone-connect.md) selects an approved, shared host.
Desk's machine name opens **Machine**. **Back to Machines** and
**Disconnect workspace** both leave the account signed in. Sign-out belongs
to native Account. See the [private host contract](../apps/engine/crates/phone-host/README.md)
for launch, storage and teardown.

The private host and the Angular entry share this contract.

- Native loads the bundled entry at exactly `http://127.0.0.1:<port>/phone/`
  on a random handset port. The top-level GET carries a one-use
  `X-Elevenex-Launch` header and the user agent includes both
  `ElevenexPhone/1` and `ElevenexConnect/1`. The host supplies the HTML CSP
  nonce and a distinct document secret in `meta[name="elevenex-connect"]`.
  Each secret is 64 lowercase hex characters. Neither belongs in a URL.
  `host/connect-document.ts` removes the marker before Angular routing and
  refuses invalid launches. The asset base stays at `/`. The router mounts at
  `/phone/` and Back and Forward use same-document history at that exact URL.
- Every API request including event streams uses the pinned origin,
  `credentials: 'omit'`, `X-Elevenex-Phone: 1` and the in-memory
  `X-Elevenex-Document` header. The host must disable cookies, restrict
  navigation and assets to its origin, and intercept the top-level GET
  `/phone/machines`. There is no JavaScript bridge. A viewer uses the same
  host and port over `ws:` with the sole echoed protocol `elevenex.<secret>`.
- Before opening the remote lease, `host/connect-device.ts` reads
  `GET /phone/device`. The native app owns private storage per approved
  account and machine. A new snapshot is `{"revision":0,"values":{}}`.
  The mirror coalesces changes and serializes POSTs of the current revision
  and complete string map. The limit is 3 MiB of UTF-8 JSON, 128 entries and
  1,024 UTF-16 units per key. A 200 receipt advances the revision. On a
  conflict (409) or missing receipt, **Retry save** rereads the snapshot
  before writing. Copy your writing before leaving if another document
  changed the same drafts. Storage recovery never sends a message.
  Conversation drafts and navigation use the same bounds as the browser below,
  entirely outside Web Storage. An abrupt process kill can lose pending edits.
- `POST /phone/open` creates a fresh scope and retires the previous one.
  A renewal must identify the same machine and remote host. Access denial
  offers a return to Machines. `POST /phone/logout` disconnects only this workspace.
  A successful disconnect retains drafts and recent places.
- A validated Connect document can reach loopback even when the WebView
  reports offline. Only the authenticated host and Rust controller can
  establish access. WebView network hints neither end the lease nor trigger
  retries. The client can retry opening a scope with backoff while the
  private host is available. If the underlying connection closes, reopen
  the machine from Machines. Work can continue on the computer meanwhile.
  HTTPS browser sessions still follow browser network hints.

### Resume writing in Connect

Reopen the same machine with the same enrollment. A device save preserves
local writing. Check the actual file, task or conversation after an interruption.
**Retry save** retries device storage only. It never submits work to an agent.

| Where to resume | Private snapshot limit | Recovery |
| --- | --- | --- |
| Threads → Drafts | 48 chat drafts, 524,288 JSON characters total | Open the original conversation. Check delivery before resending. Restore missing context manually. |
| Tools → Files in the original task | 12 edits, 832 KiB total | Open the file or its draft in the root folder. Review changed text in Compare. Keep editing, use disk or save a copy. A changed checkout or branch blocks overwrite. |
| New work, or Projects → Unfinished briefs for a brief put aside | 12 briefs, 128 KiB total | Review the project, repository, branch and any existing task. Choose agent and team settings again. Restored briefs start with review before sending. |
| Desk → lead → Replies, the original follow-up, My answer or Ask lead | 48 replies, 96 KiB total | Return to the same field on that lead. Check chat before sending if a prior delivery was interrupted. |

`host/native-writing.ts` counts UTF-8 bytes including JSON escaping and
reserves space for chat and navigation. Each record occupies its own slot.
Oversized edits stay in memory with a warning. Copy the text before leaving,
or shorten or clear a draft of the same kind. The last version that fit can
return after a restart. Wait for a device receipt before testing a restart.
An abrupt kill can lose edits awaiting a receipt.

A file record holds the edited buffer and baseline metadata. Paths flagged by
`sensitive()` require a deliberate reveal and stay in memory. This cannot
detect secrets typed in ordinary files. Copy private edits before leaving.
Unsent attachments, mentions, staged references, choices and agent settings
do not survive a fresh document. A browser image may already have uploaded
to the machine. Removing it from the draft excludes it from the message.

Switching machines and disconnecting retain saved writing. Sign-out and
detected revocation trigger removal of the enrollment's private data.
Check removal on another approved device if sign-out was interrupted.

### Try the bundled Connect entry locally

Run `pnpm phone:build`, then `pnpm desktop:preview`. From another terminal
at the root, run the following with a fresh output directory.

```sh
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-connect.mjs --url http://127.0.0.1:4310 --width 390 --height 844 --out artifacts/phone-connect
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-recovery.mjs --url http://127.0.0.1:4310 --width 390 --height 844 --out artifacts/phone-recovery
```

The scenario takes sample data from the gallery. It loads the release
bundle in a separate sandboxed Chromium window without a preload, using a
disposable authenticated [loopback fixture](../apps/renderer/preview/phone/connect-fixture.mjs).
After an initial snapshot failure, Chromium reports offline through retry,
keyboard use, Back and Forward. The host withholds a lease on resume until
the 25-second request deadline. The trial checks cancellation, a fresh chat
stream and a lead change that updates the Desk badge and refreshes ownership
before Send is enabled. It also checks a second launch with a saved draft, a missing save receipt,
terminal frames, machine navigation and disconnect. It checks both themes,
reduced motion, landscape and 32px root text at 320px and 390px widths.
The recovery scenario writes a brief, a lead reply and an edit, withholds a
device receipt, reloads after an external edit and checks the explicit Save.
Check the PNGs and `verified` in `report.json`. These trials simulate the handset.
Test native authentication, private file storage, clipboard permissions,
WebCodecs and system keyboards on devices.

## Desktop HTTPS release and pairing

The host serves `apps/desktop/phone` at the origin root over HTTPS, with an
HTML fallback for document routes. The Angular release entry uses
`production,phone` and `tsconfig.phone.json`. The host replaces
`__ELEVENEX_PHONE_NONCE__` on `ex-phone-root` with its per-document CSP nonce.
Keep missing assets and API failures separate from the HTML fallback.
Instrument Sans, Geist Mono, the web manifest, branded PNG icons and the
Apple touch icon ship locally. The manifest launches `/` in standalone mode.
There is no service worker caching authenticated documents or API responses.

Follow the [browser host guide](phone-host.md#pair-use-and-revoke) for pairing,
confirmation and revocation. In the web workspace, tap the machine name on
Desk to see the origin, storage warnings and Home Screen instructions.

### Transport and lifetime

- `host/phone-gateway.ts` confines HTTP to the current origin. Requests use
  same-origin credentials, `X-Elevenex-Phone: 1`, no-store, no referrer,
  redirect errors and JSON bodies. Pairing codes stay out of URLs, logs,
  storage and error text. The host sets a Secure HttpOnly cookie.
- `POST /phone/open` with `{}` returns `{scope, machineId, name}` or 401.
  `POST /phone/pair` takes `{code, name}`. Pair, logout and document close
  return 204. `POST /phone/logout` and `POST /phone/{scope.id}/close` take
  `{}`. A fresh open follows pairing. Closing a document releases its lease.
- `PhoneConnection` owns the current scope and provides the portable
  `BACKEND_API` via `HttpClient`. All ordinary and streaming `/api/…` requests
  use the prefix `/phone/{scope.id}`. The desktop keeps its own transport,
  bridge and CSP. Phone code never installs a bridge global.
- Scope loss cancels reads, streams and viewers. A 401 returns to pairing.
  A 409 with code `stale-scope` renews the lease. Other 409s stay with the
  requesting feature. Machine failures can trigger retries with bounded backoff.
  Tool-specific failures such as `503 no-browser` stay on that tool.
  Streams follow visibility. A long sleep or page restoration renews the
  lease. Only re-establish reads. Never replay a command, prompt, approval
  or write. Reconcile an unknown outcome before asking to resend.
- `PhoneDevice` implements `DRAFT_DEVICE`. Both clients keep up to 48 chat
  drafts within 524,288 JSON characters per opaque machine ID. Keys include
  task and session. Pending delivery IDs survive a new lease. A full store
  or conflicting writer surfaces an error. Navigation is stored separately
  below 131,072 JSON characters. Transcripts, credentials and leases are
  excluded. The browser uses origin-local storage. Only Connect also saves
  eligible file edits, briefs and lead replies across reloads.

## Feature contracts

Source paths below are relative to `apps/renderer/src/app/phone`. The shell
mounts one route at a time. Its document connection survives tab changes and
its keyed machine provider owns `PhoneWorkspace`, `WorkspaceStore`,
`LeadStore`, `SessionChatDrafts`, thread filters and navigation. The phone
supplies `WorkspaceResume(null)` because it owns its own history. Desktop
providers keep their original defaults.

- Accept the typed `route` input already wired into each feature entry.
  Inject `PhoneWorkspace` for `nav`, `store`, `leads`, `api`, `connection`,
  `scope()`, `task()` and `selection()`. A null scope disables writes. Capture
  the scope, task and resource before starting work. Discard stale replies
  and release subscriptions and reads with the owning view.
- Use `PhoneNavigation.open(route)`, `.thread({taskId, sessionId}, origin)`,
  `.tools(taskId)`, `.select(tab)` and `.back()`. Use origin `'desk'` for
  interruptions so the Threads tab keeps its selected conversation.
  `navigation/phone-route.ts` owns `PhoneRoute`, `parseRoute` and `routePath`.
  Examples include `/threads/11/101`, `/desk/threads/12/102`,
  `/tools/11/files?line=7&path=src%2Fmain.ts` and
  `/tools/11/artefacts?id=plan&revision=2`. The preview adds `/phone`.
  Keep secrets and unsent writing out of routes.
- Tab stacks hold up to 12 places each. History visits restore their own tab
  while preserving newer work in the other tabs. There are up to 12 recent
  places and 48 scroll, focus and text selection records. Use `ex-phone-page`
  with `title`, optional `project` and `subtitle`, `[latest]="true"` for a following transcript,
  `phoneAction` and `phoneFooter` slots. Give meaningful controls stable,
  unique `data-focus` values. `ex-phone-tool-page` adds task context and
  loading, retry and return actions.
- For resources outside the portable API, use
  `connection.engine.request({scopeId, taskId}, resource, decode, {signal, limit})`.
  `host/phone-engine.ts` defines `EngineResource` and `PhoneViewer`. Validate
  the bounded reply and exact resource in the decoder. Pass a view-owned
  abort signal to `.viewer(target, view, signal)` for the same-origin WebSocket
  terminal, app or browser stream. For terminal resumption, provide
  `{ kind: 'terminal', terminalId, generation, after }` with the last rendered
  byte offset. File writes require a workspace identity and revision. Use
  `revision: null` only for a new file. Only named paths cross this boundary.

| Screen | What you can do |
| --- | --- |
| Threads | Find conversations across projects, filter activity, visit the archive and resume drafts. |
| [Desk](../apps/renderer/src/app/phone/desk/README.md) | Answer requests, follow leads and workers, inspect evidence and decide what to accept. |
| [Work](../apps/renderer/src/app/phone/work/README.md) | Choose a project and branch, plan work, start a task or lead, manage sessions and recover interrupted setup. |
| [Chat](../apps/renderer/src/app/phone/chat/README.md) | Choose a provider and preset, follow streams, steer or queue messages, attach files and answer questions. |
| [Files, Changes and Git](../apps/renderer/src/app/phone/code/README.md) | Search and edit files, compare a concurrent change, inspect a revision and review a Git operation. |
| [Terminal](../apps/renderer/src/app/phone/terminal/README.md) | Run scripts, switch shells, send special keys, review pasted text and read output history. |
| [Browser, Apps and Artefacts](../apps/renderer/src/app/phone/viewers/README.md) | Take control of a task browser, follow a running app and read saved reports by revision. |
| [Add to chat](../apps/renderer/src/app/phone/context/README.md) | Review a file location, diff hunk, report reference or browser crop for an existing conversation in the same task. |

### Threads across the machine

Search by conversation or agent name, project, task, branch or provider.
**Unread** includes new replies, requests and failures. **Running** includes
queued conversations. Archive opens archived sessions and conversations in
closed tasks for reading. **Drafts** searches this phone’s saved chat drafts
locally. A draft outside the known lists still opens by task and session ID.

The phone asks for 40 conversation summaries at a time through
`PhoneEngine.threads`. **Show more conversations** extends the list up to 200 rows, then
**Next conversations** moves to the next window. A sparse search follows
empty pages for up to eight reads per action. **Keep searching** continues
from there. The workspace stream updates visible rows in place. **Refresh threads**
returns to the latest matches. Back restores the loaded window, query,
filter, scroll and focus within the current visit. A new lease rechecks
the current search from the beginning. Older hosts show a limited task
page and retain task search and browsing.

Desk reads short lists of waiting and running conversations, including
nested agents. A row opens the exact chat on the Desk stack. To try it,
open `/phone?threads=1` on the component preview, open Juniper from Desk,
then search for `cedar-pass` in Threads. The
[Threads capture](../scripts/desktop-capture/scenarios/phone-threads.mjs)
uses this disposable machine.

### Device and workspace limits

The host runs the tools. Reconnect before running commands or saving files.
In a browser, preserve file edits, briefs and lead replies before reload.
Check the machine after any interrupted action. A new connection does not
prove the previous action failed.

- A browser crop shares a still image. Live element pins, agent-requested
  element sharing and browser authenticators require desktop support.
- The [HTML reader](../apps/renderer/src/app/phone/viewers/README.md#reading-a-saved-html-report)
  renders a limited subset of saved content. Scripts, frames and forms are
  inactive. Use **View source** for incomplete pages.
- Browser can fall back to JPEG. Live app pictures require H.264 through
  WebCodecs. Output and app actions remain available without video.
  Host OS permissions must be handled on the computer. Test native locks,
  pickers, gestures and keyboards on the target device.

### Extending a screen

Each owner can extend the existing component, child views, services and tests
inside their own folder. Keep the route input and the host boundary intact.
Do not execute untrusted pages in the authenticated phone document.
