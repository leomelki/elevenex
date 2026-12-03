# Shared task terminals

A shared terminal runs once on the selected task engine. The MCP caller and the desktop attach to the same process, including when a task runs over SSH. A human terminal keeps its existing app-launch lifetime. An agent launch belongs to the task until it is stopped, disposed, the task finishes, or the engine exits. Opening a chat link, listing terminals and reconnecting only observe existing state.

## Using the tools

| Operation | Contract |
| --- | --- |
| `run_terminal` | Choose one shell command, literal argv, or `mode: "shell"`. Use a unique short request ID per intentional launch. The default yield (2.5 seconds on Windows for ConPTY output drain, one second elsewhere) returns output and a native exit code for short commands. `yieldMs: 0` is suitable for a foreground development server. `reveal: true` selects its tab in the foreground calling conversation. |
| `read_terminal` | Use the previous `nextCursor` for incremental plain text. `view: "tail"` gives recent output. `view: "screen"` reads the confirmed active grid, cursor and alternate-screen state through the existing headless worker. `waitFor: "exit"` waits through noisy output. A wait deadline leaves the program running. |
| `write_terminal` | Send text with optional `submit: true`, or a named key. It returns new output in the same call. Input keys are deduplicated per run; reuse the original request ID when its reply is lost. |
| `list_terminals` | Lists this caller’s shared terminals and pages of recent launch receipts. A request-ID lookup reconciles an interrupted launch. Private human shells and sibling conversations’ terminals are excluded. |
| `stop_terminal` | Stop an agent-owned run and retain its output. Ctrl-C interrupts a foreground command. Dispose an ended tab to release its screen and output. A human retains close authority over their own shared shell. |

To reveal an existing terminal, use `show_user` with its `terminal` handle. Opening a receipt or issuing a reveal only navigates on a matching foreground desktop. Missions can direct the person to the designated task’s Terminal panel for a pending launch.

Shell text runs through Windows PowerShell or POSIX `/bin/sh`. Use literal argv when the executable’s exact exit code matters. Cwd is resolved inside the live task checkout. Keep servers in the foreground so the PTY owns their lifetime. Independently daemonized services require their own lifecycle management.

## Execution and access

The MCP handlers resolve session identity on the backend, independently of window focus. Coding sessions can target their own task. Missions supply an explicit task and require desktop consent to launch there. A plan session can observe an authorized terminal. Restricted or unknown harness permissions produce a proposed launch in the desktop. The proposal expires after ten minutes. The private desktop transport authorizes its exact command or argv and cwd. **Run once** permits observation. **Run with agent input** also authorizes subsequent input as the host account. A runtime that explicitly permits unrestricted native execution on the current turn can start a terminal directly. No MCP argument can grant that authority.

The person can take control of an agent terminal. Agent reads and writes immediately pause, including pending reads. Handing it back shares the visible screen and begins a fresh plain-text window. On a human terminal, **Share with agent** grants the selected conversation the current screen and future output. **Allow agent input** explicitly grants the keyboard. **Stop sharing** revokes the handle without stopping that shell.

- `AgentTerminalService` owns admission, exact durable task assignment, launch proposals, live tab membership and explicit human grants. Task finish and checkout release call its cleanup path.
- `AgentTerminalRun` serializes changes to one generation’s control and tracks its native exit, input receipts, pending observations and final status. Reads subscribe to output and exit events. The existing PTY manager and screen worker retain process and display ownership.
- `TerminalJournal` reserves each task/session/request identity with a launch fingerprint before spawn. The engine retains at most 16,384 receipts, with ended receipts eligible for pruning after 30 days. Engine restart cancels pending grants and records interrupted active work as unknown. An interrupted launch that reached the execution grant keeps its checkout reserved until a different OS boot confirms that the previous processes are gone. It never replays input or relaunches an interrupted command.
- Each task admits 16 desktop terminals, with at most 128 agent runs/grants per engine. Under pressure an unseen, ended agent tab can be reclaimed. Human tabs and viewed results remain until explicit close. Plain text retains 512 Ki UTF-16 units per shared stream, one page is at most 32,000 characters, and an expired cursor reports a gap. Large command transcripts can also retain their first 4 MiB in an unlinked, owner-private temporary file. The engine allows 16 such files (64 MiB total). Input takeover or disposal releases the spill. Use scoped file tools with a project-generated log for larger permanent evidence. Application telemetry and launch receipts do not record terminal input or transcripts.

## Saved Actions migration

The supported desktop and the old session toolbar no longer offer Actions. New MCP clients use the terminal family. `start_app` accepts an executable/argv or an Android virtual device. Existing saved-command rows remain in SQLite. A bounded startup reconciliation checks surviving legacy tmux jobs and keeps them as task-finish blockers while they are live. Legacy HTTP reads and an explicit stop remain for recovery. New Action launches, edits, deletion and the Action terminal WebSocket are retired.

To recover definitions outside the UI, open a read-only copy of the backend SQLite database and page this query by the last returned ID. The command column is data. Export privately and run a command only in the intended current task.

```sql
SELECT id, workspace_id, name, command
FROM actions
WHERE id > 0
ORDER BY id
LIMIT 100;
```

