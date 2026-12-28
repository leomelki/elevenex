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

## What it keeps

`<data>/tasks/<id>/profile` (cookies and storage of a task), `tabs.json` beside
it, `chromium/` (a downloaded browser, and which versions were seen) and
`downloads/` (emptied at every start). One host at a time may use a folder.
The engine keeps a `node-v…/` there for machines without a Node.js.

It uses a Chromium of its own or of Playwright if there is one, else the
installed Chrome, on Windows Edge, else it downloads Chromium. At most four tasks
have a browser at once; the one nobody has used for longest makes room. One that
nobody looks at and no agent uses closes after 30 minutes, an empty one after a
minute. Its tabs come back with it.

When Chromium cannot start on a Linux machine the message names a command:
`node main.cjs setup --data <folder> [--check | --system]`.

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
`--without-ffmpeg`): that folder and a Node.js 22 or newer, or Electron with
`ELECTRON_RUN_AS_NODE=1`, are all a machine needs. The engine looks for it as
`browser-host/` beside itself.

`node test.mjs [part of a file name …]` runs the tests with the browser of this
machine, without windows. `test/engine.ts` is the other end of the pipes.
`REUSE_PACKAGES=1` does not compile `packages/*` again, and `HOST_NODE` names another
Node to run the host with, such as an Electron. With the real engine:
`cargo test -p browser -- --ignored` in `apps/engine`.
