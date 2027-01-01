# Phone terminal

Open **Tools → Terminal** in a ready task. The computer owns the programs.
Leaving the screen releases the viewer and keeps the programs running.
The [phone host guide](../../../../../../docs/phone-host.md) explains when
revocation or a machine change ends shells created by the pairing.

## Working in a terminal

- Select an existing terminal, choose **New shell**, or review a project
  script. Search larger script lists by name or command. Creating a terminal,
  running a script, interrupting, rerunning, closing, sharing, taking over,
  handing back and answering an agent request each require a deliberate
  confirmation. A changed target or an interruption during the last check
  cancels that attempt.
- **Close terminal** applies only to the run you reviewed. If a script
  restarts, open **All terminals** and review the new run before closing it.
  If the computer rejects guarded close, update Elevenex on that machine.
  The phone never retries a close using just the terminal number.
- The current terminal name switches back to the list. Back returns to the
  previous place. **Terminal controls** shows the directory, command, status,
  reported ports, agent access and links to this task’s other tools.
  **Recent context** reads a short plain-text excerpt from the computer.
  Port numbers are informational. The browser link opens the task browser.
- Tap the screen or **Type in terminal** for live input. Enter sends Return.
  Use **Ctrl** once followed by a letter, or use a hardware keyboard.
  Ctrl+C opens the interrupt review. Escape and Tab reach the program while
  typing. Shift+Tab leaves the field. The keyboard button hides or shows the
  native keyboard. A committed composition goes through once. Leaving the
  field clears an armed modifier and unfinished composition.
- **Received** means the terminal accepted the input. It says nothing about
  command success. After an uncertain delivery, inspect the output before
  choosing **Checked**. No keys are replayed. **Use here** requests focus
  when another view has it. **Take over** needs confirmation when an agent
  has the keyboard. An agent watching a shared shell can still see output
  after takeover. Use **Stop sharing** to end that access.
- **Paste** opens an editable review. Reading the clipboard requires a tap.
  Native paste and multiline insertions also go through review. Check the
  destination and line breaks. Return characters and tabs can run commands.
  If sharing changes during review, keep the draft and check who has access
  before reopening it. The phone sends at most 64 KiB in UTF-8 including any
  bracketed-paste delimiters. It never adds Return. Unsafe control characters
  are refused. If the clipboard API is unavailable, use native paste or copy
  through the system selection menu.
- **Keep draft** leaves the review without sending. Up to 16 unsent paste
  drafts live in memory under the current machine, task, terminal and program
  generation. A different run never receives one. Text belonging to a stopped
  or replaced program remains under **Unsent text** in the list for selection
  or discard. Reloading the document or leaving this machine clears drafts.
- Scroll the live surface and use **Latest** to return. **Output history and
  copy** freezes up to 2,000 screen rows or 256,000 characters for finding and
  copying text. Selecting a range copies that range. A server snapshot can
  replace previous scrollback after the computer has dropped older output.

## Ownership and protocol

`TerminalComponent` keeps the existing [route](../navigation/phone-route.ts).
The list and selected switch use `data-focus="terminal-<id>"`, with
`aria-current="true"` on the selected switch. The route’s `runId` is the
agent handle when present, otherwise the generation. Either kind of deep
link must identify one program in the scoped inventory. An expired link
never falls back to a different shell.

`TerminalWorkspaceComponent` owns the task inventory, invalidations and
confirmation flow. `terminal-actions.ts` validates replies and checks the
reviewed operation against the current row and a fresh list. The only
transport is [PhoneEngine](../host/phone-engine.ts) through the approved
list, context, create, action and viewer routes. Both Connect and the browser
gateway forward `POST /api/desktop-workspace/tasks/{task}/terminals/{id}`
with `{"type":"close","generation":"<reviewed UUID>"}`. Even for a link
opened by agent handle, the generation comes from the reviewed row.

The engine selects the task's exact terminal instance and keeps it through
stop and removal. A replacement already in the tab yields HTTP 409
(`stale-terminal`). A later replacement cannot be removed by the old close.
Success returns `{"accepted":true}`. The ID-only DELETE remains available to
legacy clients. After an unknown outcome, use **Check now** to refresh the
inventory before initiating another action. No mutation is replayed.

`TerminalRunComponent` lazy-loads the existing
[terminal surface](../../task-terminal/README.md) only for a selected screen.
It selects xterm's DOM renderer on every phone layout, including landscape.
WebKit can leave the screen blank even when WebGL initializes and the
screen reader receives output. The DOM path avoids allocating a WebGL
context and shares the desktop style nonce, fonts, Unicode, ANSI colors,
theme observation and accessibility support. No terminal output can
open a URL, drive the clipboard or become a keyboard event. The native field
and touch controls are the input source. The phone shell accounts for safe
insets and keyboard height. The surface proposes a new grid after layout
changes and renders output at the size reported by the computer.

`PhoneTerminalStream` owns the socket, deadlines, drawing queue, receipts
and reconnect delay. It checks each binary frame with `taskTerminalFrame`,
requires the exact identifying row as well as writable control, and advances
the resume offset only after drawing. Input sequence numbers start at one
per socket. Only receipt metadata is retained. A fresh lease revalidates the
inventory and opens a new view. A short suspension of the same view resumes
from the rendered byte offset.

## Reproduce the preview

Use the [component preview setup](../../../../../../docs/phone.md) and
the [capture guide](../../../../../../scripts/desktop-capture/README.md).
From the repository root, with the preview running, use an empty output
directory and substitute the loopback port if needed.

```sh
pnpm --dir apps/renderer exec ng test --watch=false --include "src/app/phone/terminal/**/*.spec.ts"
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-terminal.mjs --url http://127.0.0.1:4310 --width 390 --height 844 --out artifacts/phone-terminal/trial
```

The [capture fixture](../../../../preview/phone/terminal/capture-fixture.mjs)
runs only inside the disposable preview document. It simulates the engine
and system clipboard while the real phone components and xterm render and
receive input. It starts with a 120 × 40 computer grid and acknowledges
the phone's resize. The scenario checks for visible text pixels in both
themes, during typing, after rotation and during scrollback and recovery.
Inspect the live screen and **Output history** PNGs and require `verified: true` in
`report.json`. Physical keyboards, OS clipboard prompts, native Back gestures
and IMEs still need device checks.
