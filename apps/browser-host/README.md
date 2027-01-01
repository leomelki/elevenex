# Browser host

Runs Chromium for tasks whose browser is not on somebody's desktop: on a remote
machine, or when no desktop has it open. The engine (`apps/engine/crates/browser`)
starts it when it is first needed and stops it when no task has a browser. It is
a program of its own because agents write Playwright JavaScript; the engine never
needs Node otherwise.

```text
src/main.ts       what the engine asks for, one message at a time
src/channel.ts    messages, text and pictures over stdin and stdout
src/browsers.ts   which tasks have a browser, and when one is closed
src/viewer.ts     one person's connection: state, input, pictures, video, files
src/chrome/       one task's browser: tabs, who drives them, capture, input, network
```

## Protocol

Both pipes carry `u32 length | u8 kind | rest`, big-endian. Kind 0 is JSON. Kinds
1 and 2 are the text and binary messages of a viewer after its number (`u32`);
the engine passes them on unread. `src/main.ts` lists every order. The first is
`start`; the program ends when its input does, and everything it started with it.

- An order with an `id` is answered once, with `ok` or with an `error` of a `code`
  and a sentence for a person. `cancel` stops it.
- `run` says `began` when Chromium is there. The time of the code counts from then.
- `drained` says how much of what was sent has reached a viewer. A viewer with
  more than 4 MiB on its way is let go; video slows down long before.
- The host asks the engine one thing: whether a conversation is open in a task.

### Private download review

Only offer this when live viewer state has `phoneDownload: 1`. Its absence means
unsupported. Use the existing tab's ready download workflow ID. Require human
control (`driver: "you"`) of the active, visible, interactive panel tab. Keep the
same viewer, tab, generation and document throughout review and reading.

Send `{id, method:"download", body}` with increasing positive safe integer IDs.
The only accepted bodies and corresponding `{id, result}` payloads are

| Body | Result |
| --- | --- |
| `{tabId, requestId, generation, part:{kind:"inspect"}}` | `{kind:"inspect", token, name, origin, size}` |
| `{tabId, requestId, generation, token, part:{kind:"read", offset}}` | `{kind:"read", token, offset, size, data}` |

Identifiers and the host-issued token are UUIDs. Generation is a positive safe
integer. Show the exact untrusted, sanitized basename (`name`, at most 200 UTF-16
units), byte count (`size`, 0–33,554,432) and download's HTTP(S) origin before
asking for consent. Render them as isolated plain text. Show `null` origin as
unknown. Never substitute the tab's address. On decline, drop the token.

After approval, read serially starting at offset 0. Match the ID, kind, token,
offset and size. Canonical base64 `data` decodes to exactly
`min(49152, size - offset)` bytes. Advance by that count and stop at size,
including one empty read for size zero. The host checks each chunk against
the completed file. A fresh inspection replaces the token. On `{id, failed:true}`,
interruption or lost reply, abandon partial bytes and review again. Never fall
back to desktop `transfer` or expose it to phones.

Reading leaves the workflow intact until its five-minute expiry or teardown.
Only explicitly discard or acknowledge a separately confirmed save through the
existing workflow cancellation path. This method cannot discard, open or run files.

## What it keeps

`<data>/tasks/<id>/profile` (cookies and storage of a task), `tabs.json` beside
it, `chromium/` (a downloaded browser, and which versions were seen) and
`downloads/` (emptied at every start). One host at a time may use a folder.
On servers the engine keeps `runtime/` there, what all of this runs on.

It uses a Chromium of its own or of Playwright if there is one, else the
installed Chrome, on Windows Edge, else it downloads Chromium. At most four tasks
have a browser at once; the one nobody has used for longest makes room. One that
nobody looks at and no agent uses closes after 30 minutes, an empty one after a
minute. Its tabs come back with it.

## What a machine needs

Nothing. In the app this program runs on the app's own Electron. For servers
[`scripts/browser-runtime.mjs`](../../scripts/browser-runtime.mjs) packs what it runs on. It
is published as a release of its own, `browser-runtime-<n>`, and every engine knows it by
its checksum (`scripts/browser-runtime.json`), so an update of the engine does not
download it again. Nothing is installed for the user or the system.

- **Node.js** is the official program as its makers signed it. A program of our own
  making, such as one compiled by Bun, would be unknown to Smart App Control and Gatekeeper.
- **Linux libraries and fonts.** Chromium uses the libraries of the machine if it starts
  with them, because those get the updates of the distribution. Otherwise it gets all of
  ours, from Debian, down to the C library and its loader, and never some of each. That is
  why it also runs on Alpine and on old distributions. Our fonts are added to those of
  the machine. Raise `SNAPSHOT` there from time to time for security updates.

**Pages are always kept apart from the machine.** Chromium does that with user namespaces.
Some systems do not allow them: Ubuntu since 23.10 for programs it does not know, and most
containers. Then we start Chromium without its sandbox, but the process that all
pages come from starts through the engine, which first takes files, network, other
programs and capabilities from it ([`helper.rs`](../engine/crates/browser/src/helper.rs)). The
host looks whether every page has these limits, and closes the browser if not. Compared with
Chromium's own, a page that has broken out still sees more of the kernel, and before
Linux 6.12 it can end other programs of the user. Root gets Chromium's own sandbox, in a
namespace where it is not root. A Linux before 5.13 that allows neither has no browser.

`src/chrome/linux.ts` decides all this. To see what a machine gets:
`elevenex-engine try-browser`.

## What sites see

People drive these pages, so sites have to see an ordinary browser and not a test.
It is a real one, without a window: nothing here pretends to be another browser,
device or system. `test/sites.test.ts` asks a page.

- The driver is Patchright, Playwright with the same API that does not announce
  itself. Its version is pinned; compare `launch.ts` when that changes.
- `navigator.webdriver` is false, and no `HeadlessChrome` is in the User-Agent of
  documents, workers, service workers or requests. The name and version are those
  of the browser that runs, as in its client hints.
- `Runtime` of the debugging protocol, which a page can notice, is only enabled for
  diagnostics of a task's own servers.
- What an agent's code does can still give it away, such as `addInitScript`. So can a
  machine without a graphics card.

## Working on it

`node build.mjs` writes `dist/main.cjs`. `node build.mjs --stage <folder>` also
puts the packages beside it that cannot be bundled (Playwright, ffmpeg unless
`--without-ffmpeg`): that folder and a Node.js, or Electron with
`ELECTRON_RUN_AS_NODE=1`, are all it takes. The engine looks for it as
`browser-host/` beside itself.

`node test.mjs [part of a file name …]` runs the tests with the browser of this
machine, without windows. `test/engine.ts` is the other end of the pipes.
`REUSE_PACKAGES=1` does not compile `packages/*` again, and `HOST_NODE` names another
Node to run the host with, such as an Electron. On Linux, `BROWSER_RUNTIME` is a folder with the
unpacked runtime and `BROWSER_HELPER` an engine. With the real engine:
`cargo test -p browser -- --ignored` in `apps/engine`.
