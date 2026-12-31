# Elevenex on a phone

The phone client is a separate Angular application in
[`apps/renderer/src/app/phone`](../apps/renderer/src/app/phone).
It talks to the computer serving it. The computer owns the workspace, agent
processes and authorization. A project contains tasks, each with a checkout
and conversations. A conversation link always includes both task and session.

## Try it locally

Run these commands from the workspace root after the regular [desktop setup](../apps/desktop/README.md).

| Command | Result |
| --- | --- |
| `pnpm desktop:preview` or `pnpm phone:preview` | Angular preview on loopback. Open [the phone workspace](http://127.0.0.1:4310/phone) or [the pairing preview](http://127.0.0.1:4310/phone?pair=1). |
| `pnpm phone:test` | Check the phone entry with TypeScript and run the focused Angular specs. |
| `pnpm phone:build` | Build the release web assets into `apps/desktop/phone`. |
| `pnpm desktop:build` | Build the desktop and phone entries side by side. Desktop packaging includes both directories. |
| `pnpm desktop:test` | Run the desktop and Angular suites, including `test/phone-host.test.cjs` when present. |
| `node scripts/phone-client-test.mjs` | [Pair and code with a disposable engine](phone-trial.md) over loopback HTTPS and WSS. |

Use any eight **invented** digits in the pairing preview. The preview has its
own in-memory HTTP and event-stream fixture in
[`preview/phone`](../apps/renderer/preview/phone). It exercises the real
transport, decoders, stores and screens. Its machine identity is reserved for
the preview. Keep synthetic activity and capture controls in this directory.

Try the interruption flow. In Threads, find **Retry failed payments**, type a
draft, switch to Desk and answer the question about offline maps. Tap Threads
once. The original conversation and writing return. Open its changes, inspect
a file and use Back. Reselect Threads to see the list. Switch the working task
in Tools and revisit an exact file under Recent places.

With that preview running, capture a fresh directory using the
[capture runner](../scripts/desktop-capture/README.md).

```sh
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-shell.mjs --url http://127.0.0.1:4310 --width 390 --height 844 --out artifacts/phone-shell
```

Open the gallery and check `verified` in `report.json`. The scenario exercises
the pairing and confirmation screens, picker discovery, touch, keyboard,
viewport changes, both themes, reduced motion and interrupted transitions,
focus, scroll, Back and Forward, live updates, decisions, drafts, conflicts,
lease replacement, an explicit send and sign-out. It simulates a software
keyboard by reducing the visual viewport. Use real devices for system
keyboards, browser gestures, native navigation, display cutouts and trust.

## Release and pairing

The host serves `apps/desktop/phone` at the origin root over HTTPS, with an
HTML fallback for document routes. The Angular release entry uses
`production,phone` and `tsconfig.phone.json`. The host replaces
`__ELEVENEX_PHONE_NONCE__` on `ex-phone-root` with its per-document CSP nonce.
Keep missing assets and API failures separate from the HTML fallback.
Instrument Sans, Geist Mono, the web manifest, branded PNG icons and the
Apple touch icon ship locally. The manifest launches `/` in standalone mode.
There is no service worker caching authenticated documents or API responses.

1. On the computer, open the workspace to share and choose **File → Pair Phone…**.
   The [host guide](phone-host.md) covers the private address, trusted HTTPS
   certificate, key and network settings. Saving the settings and starting
   pairing are separate actions. Keep the computer awake.
2. In [Elevenex for iOS](../apps/ios/README.md) or
   [Elevenex for Android](../apps/android/README.md), open **Machines** and
   enter the HTTPS address exactly as shown. A browser can open the same
   address. Check the computer name and origin. Enter the phone name and
   single-use eight-digit code, then confirm the request on the computer.
   The phone waits up to 100 seconds for confirmation.
3. On Desk, tap the machine name to inspect trust and device storage.
   **Disconnect this phone** asks for confirmation before revoking access and
   clearing this machine's drafts and recent places. If the result is
   uncertain, check access on the computer before trying again.

WKWebView and Android System WebView load the same `/` entry. With the
standalone user-agent token `ElevenexPhone/1`, both pairing and machine
settings expose **Change machine** as a real top-level same-origin
`<a href="/phone/machines" target="_top">`. The native app intercepts that
document navigation. The token controls UI discovery only. It never grants
access, selects a backend or changes request authentication. Browsers instead
show Home Screen installation instructions in machine settings.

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
  requesting feature. Machine failures show Retry with bounded backoff.
  Tool-specific failures such as `503 no-browser` stay on that tool.
  Streams follow visibility. A long sleep or page restoration renews the
  lease. Only re-establish reads. Never replay a command, prompt, approval
  or write. Reconcile an unknown outcome before asking to resend.
- `PhoneDevice` implements `DRAFT_DEVICE`. It keeps up to 48 drafts within a
  budget of 524,288 JSON characters per opaque machine ID in origin-local storage.
  Keys include task and session. Pending delivery IDs survive a new lease.
  A full store or conflicting writer surfaces an error instead of evicting
  unsent text. This is local writing on a trusted device. Transcripts,
  credentials and leases are excluded. The separate navigation record has
  a 131,072 character limit. Unsent new-work briefs stay in memory while
  switching tabs. Only conversation drafts survive a document reload.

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
  abort signal to `.viewer(target, view, signal)` for the same-origin WSS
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
| [Browser, Apps and Artefacts](../apps/renderer/src/app/phone/viewers/README.md) | Take control of a task browser, follow a running app and inspect exact saved documents. |

### Device and workspace limits

The host runs the tools. Without a connection you cannot run commands or
save changes. Save files and send or copy important briefs before reloading
or changing machines. Unsaved file edits, attachments and open forms can be
lost if the system discards the document. Android keeps one signed-in origin
at a time and clears site data when switching origins.

The browser can fall back to JPEG. Live app pictures require H.264 support
through WebCodecs. Output and app controls remain available without video.
Use the desktop for browser file transfers, authentication devices, sharing a
picked element and interactive HTML artefacts. On the phone, inspect saved
HTML as text or source. It cannot run inside your authenticated workspace.

### Extending a screen

Each owner can extend the existing component, child views, services and tests
inside their own folder. Keep the route input and the host boundary intact.
Do not execute untrusted pages in the authenticated phone document.
