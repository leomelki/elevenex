# Task apps

Ask the agent to start the app it is working on, or to open an Android virtual
device of the machine. The **Apps** panel of the task shows the app's windows, and
you use it there with mouse and keyboard, wherever its machine is.

## Using it

- The **Apps** tab is there while an app runs or waits for you. The agent's **Open
  app** link leads to it.
- Click in the picture, or Tab to it and press Enter, to use the app. **Shift +
  Escape** gives the keyboard back. A click for a window that has just been replaced
  is not passed on; click again.
- **1:1** shows one pixel of the app as one of your screen. **Open in a separate
  window** gives the app a window of its own. Closing a view leaves the app running.
- The picture follows the app: a larger window, dialogs, menus and lists are part of
  it. It waits while the app has no window and while the machine's screen is locked.
- **Logs** shows what the app printed. An app that has ended keeps its tab, with its
  exit code and output, and **Launch again** starts exactly the same command.

## What an agent may do

| Tool | |
| --- | --- |
| `start_app` | A program with its arguments (`argv`) or an `androidDevice`. Waits for the first window, 20 seconds unless told otherwise |
| `list_apps`, `get_app` | How apps of its task are doing. `get_app` can wait for the first window or the end, and return a picture of the app |
| `read_app_output` | The end of what an app printed, or what is new after a cursor |
| `stop_app` | Ends an app and everything it started |

Arguments are passed on literally, never through a shell. The app runs as your
account, outside of any sandbox of the agent, in the task's checkout or a folder in
it. So it starts at once only if the conversation may run programs without asking,
or its agent has asked you already, which is the same rule as for terminals.
Otherwise the panel shows the exact command and waits for **Launch**. A request
waits as long as it takes, also through a restart of the engine.

An agent cannot use mouse or keyboard in an app. For web pages it has the browser.

## Lifetime

A run belongs to its task. Up to four run at once in a task, sixteen on a machine.
Finishing the task ends them, and the checkout is not reused before every process
is gone. An app gets a moment to close its windows and is ended then. If the engine
ends, its apps do too, and the panel says so.

## What the machine needs

If something is missing, the panel shows the steps, and **Launch** tries again.

| Machine | |
| --- | --- |
| Windows | Version 10 (1903) or later, somebody signed in, the screen not locked. Showing apps needs an H.264 encoder: editions with an N lack it without the Media Feature Pack. The app's windows are on the desktop of whoever is signed in |
| macOS | Version 14 or later, somebody signed in, the screen not locked. **Elevenex Agent** needs Screen & System Audio Recording to show apps and Accessibility to use them. Without them the app still starts. See the [Mac guide](../apps/engine/crates/apps/native/macos/README.md) |
| Linux | `python3` in `/usr/bin`, `Xvfb` and, to show apps, `ffmpeg` with libx264. `dbus-daemon` and `openbox` are used if they are there. Each app gets a display of its own that nobody else sees, 1280 × 800 unless the agent asks for another size. Programs that only speak Wayland do not run |
| Android | The SDK with the emulator, found by `ANDROID_HOME` or in its usual place, a virtual device, and hardware virtualization (`emulator -accel-check`). The device starts fresh each time and forgets everything at the end |

Known limits: on Windows, programs that read the mouse or keyboard directly (many
games), and menus a program opens at the pointer of the machine itself, do not follow
what you do in the panel. Windows of programs that run as administrator cannot be used.
On a Mac the app has to be in front to be used; the first click brings it there.

## How it works

See [`crates/apps`](../apps/engine/crates/apps/src/lib.rs) for the engine's part and
[its helpers](../apps/engine/crates/apps/native/README.md), one small native program
for each system. The panel is described in the
[renderer guide](../apps/renderer/src/app/task-apps/README.md).
