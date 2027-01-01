# Task terminals

`TaskTerminalComponent` shows the terminals of a task with the shared
[`TerminalView`](../views/README.md): the person's own shells, project scripts and
the terminals of agents. The programs belong to the engine
([`crates/term`](../../../../engine/crates/term/src/lib.rs)). They go on when nobody
looks, when a window reloads and when a connection breaks.

```html
<ex-task-terminal [selection]="{ scopeId, taskId }" [visible]="open" [changes]="store.terminalChanges" … />
```

| File | Owns |
| --- | --- |
| `task-terminal.store.ts` | The list of a task and actions on it. Reads again when `changes` names the task, never on a timer |
| `task-terminal.component.ts` | Up to eight screens, which one is shown, focus, links and the first shell |
| `terminal-connection.ts` | One view of one terminal: frames in, messages out |
| `terminal-surface.ts` | xterm: drawing, size, search, command marks, theme, WebGL |
| `terminal-local-echo.ts` | Predicted typing on slow connections |
| `agent-terminal-controls`, `terminal-share-menu` | What an agent may do here |

## A view

`window.elevenex.taskTerminalView(scope, shown, receive)` opens a channel from the page
to the engine. The main process checks the window and the task, connects a WebSocket and
hands the bytes on through a `MessagePort` without reading them. They end together.

The engine sends frames: four bytes with the length of a JSON header, the header, then
raw output. `taskTerminalFrame` in `packages/shared` checks them. A view says which
output it has (`generation`, `after`) and gets the rest, or a `snapshot` of the screen
if that is gone. It answers `drawn` with how far it has drawn, and the engine holds
output back for a view that cannot keep up; the others and the program are not slowed.

- **The engine decides the size.** A view asks with `resize`, and draws each piece of
  output in the size it was written for. The view that has the focus wins.
- **The engine answers questions of programs** (cursor position, colours). The answers
  of xterm are dropped, so that a hidden or doubled view changes nothing.
- **Input is numbered and never sent twice.** What was on its way when the connection
  broke may have arrived; nobody can know, so it is not repeated. Typing is possible as
  soon as the engine says `writable` again.
- After a loss the component connects again by itself, first after 250 ms and at most
  every 15 s. A notice appears only when the first attempt failed. It floats above the
  output and moves nothing.

Do not put output through Signals, and do not add a second way to read it.

## Behaviour

- `TerminalSurface` opens xterm with the window's style nonce. Desktop adds
  WebGL by default, falls back to DOM on activation failure or context loss,
  and retries on reattachment. The [phone viewer](../phone/terminal/README.md)
  passes `{ renderer: 'dom' }` to keep the original DOM renderer throughout
  the surface lifetime. Both paths use the same buffer, theme and accessible rows.
- Opening the panel starts one shell if the task has none, once. A skeleton of its first
  prompt is shown when that takes longer than 150 ms. `terminal-metrics.ts` mirrors how
  xterm 6 rounds its cells; look at it again when xterm is upgraded.
- Hiding the panel, minimising the window or changing the task lets go of the view and
  the WebGL context and keeps the drawn screen. Closing the last tab closes the panel.
- Selecting a tab focuses its terminal. Nothing else takes the focus, and it comes back
  after a reconnect or a restored window.
- Terminals end when the person closes them, when the task is finished, or with the last
  window of the app that made them. Terminals of a crashed engine are gone; a new shell
  starts, and nothing is run again.
- A tab shows the running program, a port it listens on, `attention` when an agent asks for
  something, and a dot when something was printed since somebody last looked.
- **Ask the agent** takes the last lines of a failed command from the engine and puts them
  into the draft of the conversation. It sends nothing.
- A port opens in the browser of this computer. The main process asks the engine again
  whether the program still listens there and forwards the port of a server.

## Agents

An agent's terminal says who types. While the agent has the keyboard, the engine refuses
the person's keys; **Take over** changes that and hides the terminal from the agent until
**Show the agent and hand back**. A command that needs approval is shown as text with
**Run command** and **Decline**, before any program runs. The person can share a terminal
of their own from the share menu, to watch or to type, and stop that at any time.

## Predicted typing

On by default only where the echo takes at least 30 ms (median). It needs a prompt that the
shell integration marked, and one confirmed echo in it. Predictions are drawn by xterm and
taken back before real output is drawn. Enter, completion, history, paste, IME, wide
characters, wrapped lines and full-screen programs are never predicted.

## Security

xterm writes style attributes that the CSP blocks, so `terminal-style-nonce.ts` gives its
sheets the page's nonce and turns the few declarations of its DOM renderer into CSSOM. The
CSP stays as it is. Clipboard access (OSC 52) and links (OSC 8) of programs are off. Marks
of the shell integration carry a random token, so that output cannot pretend to be a
command. That does not protect from a hostile program of the same user.

## Trying it

`pnpm desktop:preview`, then `/terminal-stream` (`?agent=asking`, `?agent=running`, `?share`,
`?closed`) and `/terminal-rendering`. `preview/terminal-engine-fixture.ts` plays the engine
there and in the specs. The [capture guide](../../../../../scripts/desktop-capture/README.md)
lists the scenarios; `real-engine.mjs` uses a real one.
