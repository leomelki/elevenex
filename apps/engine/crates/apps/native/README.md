# Helpers of task apps

One runs for each app, for as long as the app does. It starts the app in a process
tree of its own and ends that tree completely. While somebody looks, it also makes a
video of the app's windows and passes on mouse and keyboard. `scripts/app-host.mjs`
builds the one for this system; it is delivered as `app-host/` beside the engine.

| | Processes | Picture | Input |
| --- | --- | --- | --- |
| `windows/` C++, MSVC or llvm-mingw | A job object that ends with the helper | Windows Graphics Capture of the front window with its dialogs, menus and lists, composed by Direct2D, encoded by Media Foundation | Messages to the app's windows. The machine's own mouse and keyboard stay with whoever sits there |
| `linux/` Python, its library only | A subreaper: whatever loses its parent becomes a child of the helper | A private X display, encoded by ffmpeg | XTEST on that display |
| `macos/` Objective-C and C | A process group | ScreenCaptureKit and VideoToolbox, in **Elevenex Agent.app** | Quartz events. See [its guide](macos/README.md) |

## The wire

`src/wire.rs` is the engine's end. Standard error is the output of the app. The end
of standard input means that everything has to stop.

To the engine: `u32 size | u16 width | u16 height | u8 flag | bytes`, numbers
big-endian.

- A picture: H.264 (constrained baseline) as Annex B. Flag 1: it can be shown
  without the ones before it, and starts with its parameter sets. Flag 2: the first
  one of other windows or another size.
- Flag 4: a PNG that was asked for, with the id of the order in place of the size.
- Flag 128: words. `started`, `window` (the first one), `exited <code>`,
  `failed <why>`, `problem <name>` (`src/problem.rs`), and `screen` with `live`,
  `waiting`, `locked` or `failed <why>`.
- No bytes: the receipt for an order, its id in place of the size and the outcome as
  the flag: 1 done, 2 needs a permission, 3 the app is not in front, 4 another window
  is in the way, 0 anything else. Id 0 is how a Mac says why it stopped looking.

From the engine, a line for each order: `watch`, `unwatch`, `release`, `still` and
input. Windows takes words (`<id> <order> …`), the others JSON. Windows also knows
`shown <count>`, `whole` and the number of the scene a click is for: it encodes no
more than three pictures ahead of whoever looks, so a slow connection gets fewer
pictures and not later ones. The others send thirty a second at most and leave it to
the engine to drop what does not fit; they make one whole picture a second.

## Trying one

- `cargo test -p apps`: the engine's part, with a helper that only pretends.
- Windows: `ELEVENEX_APP_HOST=<folder of app-host.exe> cargo test -p apps --test windows -- --ignored`.
- The product, on Windows: `scripts/desktop-capture/scenarios/real-app.mjs`.
- Mac: `node scripts/test-task-app-macos.cjs` builds the helper and checks its lifetime.
