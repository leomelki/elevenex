# Subprocess environments

`system-paths.ts` owns bounded global and per-worktree login-shell captures,
binary discovery and environment assembly. `ShellEnvService` starts the global
capture once the MCP endpoint is configured, in parallel with module
initialization. Backend readiness still gives that capture the configured
bootstrap wait. A single backend timer refreshes the host environment every
five minutes, including during idle or socket-only sessions. Desktop model
picker reads reuse host discovery for ten seconds. Explicit model refreshes
bypass that throttle. Overlapping requests share the same capture. Worktree
shells are only loaded on demand.

`agent-runtime/agent-cli-discovery.ts` tracks the resolved executable for
Claude Code, Codex, Pi, OpenCode and Antigravity. It checks all five after a
scheduled host refresh and just the requested provider on picker reads.
Changes to the resolved file, including in-place replacements and retargeted
symlinks, trigger that provider's catalog refresh. These checks do not run
version commands. Providers retain their own catalog schedules for changes
unrelated to CLI installation. Use Refresh models for changes behind an
unchanged launcher script or to force a fresh provider query.

On macOS and Linux, the backend runs the account's interactive login shell
at home. Put CLI paths in a startup file that shell actually reads. For
example, Bash login shells read the first available user login profile, which
may need to source \`~/.bashrc\`. GUI launchers with a minimal PATH also get
\`~/.local/bin\`, \`/usr/local/bin\` and, on macOS, \`/opt/homebrew/bin\` as fallbacks.

`shell-refresh-queue.ts` owns admission, priorities, coalescing, queue deadlines
and cancellation. `account-shell.ts` isolates NSS/LDAP account discovery in one
memoized worker. `binary-paths.ts` owns bounded executable discovery and its
short validation cache. The application service closes the queue, captures and
account worker on shutdown.

Codex app-server startup awaits `buildAugmentedEnvAsync()` before resolving the
CLI and spawning it. Model discovery begins during module initialization and
joins the bounded, coalesced shell capture. Warm app-server requests reuse
the initialized process without another capture.

Global refreshes replace the previous shell-owned projection instead of merging
indefinitely into `process.env`. Launch-time settings and later application
overrides keep priority. Shell-added exports removed from a later capture are
removed from the projection; changed exports update. Failed captures retain the
last good cache and projection.

The new desktop's remote daemon supplies a stable forwarded-agent socket as its
default `SSH_AUTH_SOCK`. A remote account that explicitly selects another agent
in its shell startup files takes precedence over that managed default, so Git
and agent processes use the same configured identity as interactive terminals.
This exception recognizes only the daemon's `agent.sock` beside its data
directory; explicit launcher/application agent choices and local/legacy runtime
precedence are preserved. If a later successful capture removes the shell agent,
projection restores the managed proxy. No agent sockets are scanned, no keys are
copied, and authentication/signing requests are never retried with other agents.

Capture baselines retain the launch/application environment, including arbitrary
startup inputs such as `HOME`, `ZDOTDIR`, XDG directories and `NVM_DIR`. They
remove our previous shell projection and transient state (`PWD`, prompts,
`FNM_MULTISHELL_PATH`, `NVM_BIN`, `NVM_INC`) and rebuild the startup PATH. This
keeps custom bootstrap settings without accumulating previous shell exports.
Explicit launch/application settings also take priority in worktree startup.
With no `SHELL`, use the account's login shell before the platform fallback.
Global captures start at home;
worktree captures start in the requested directory. Captures use NUL-delimited
`/usr/bin/env -0` output so multiline values remain intact instead of becoming
spurious variables. This is supported by GNU env and [macOS env](https://github.com/apple-oss-distributions/shell_cmds/blob/main/env/env.c).

Only explicit launch/application values override worktree exports; values from
our global shell projection do not override worktree changes or unsets. Binary
lookups follow current PATH/PATHEXT and recheck cached executables for removed
version-manager links. Process-launch paths use `findBinaryAsync`; concurrent
lookups coalesce and positive results are reused for one second. Explicit model
refresh invalidates this cache. The synchronous compatibility API can reuse
these results; legacy calls before warm-up may still perform synchronous I/O.
New Codex/Claude processes resolve their binary after
environment warm-up; already running agents retain their process and environment.

## Agent data folders

Users can move each agent's data folder, often to separate accounts. Resolve these
folders only through the helpers below. Read them when needed, because the login
shell can add the variables after startup.

| Agent | Folder | Where Elevenex reads history |
| --- | --- | --- |
| Claude | `CLAUDE_CONFIG_DIR` or `~/.claude` | `claude-transcript-locator.ts` |
| Codex | `CODEX_HOME` or `~/.codex` | `codex-home.ts`, `CodexHistoryService` |
| Pi | `PI_CODING_AGENT_DIR` or `~/.pi/agent` | The full session path saved with the session |
| OpenCode | Owned by OpenCode | Its server's `message` list. `context` omits compacted messages. |
| Antigravity | Owned by Antigravity | Elevenex's database |

For Claude and Codex, lookups start with the folder the agent runs with, then try
the default and up to 16 remembered folders. Folders that held a conversation are
remembered in `app_settings` and are not sent to clients. History therefore stays
readable after switching accounts.

Conversations are never copied between these folders. Continuing, editing or
forking one from another folder fails with an explanation. Never replace the saved
session ID in that case, because it would hide the history.

Claude details:

- The folder can differ between worktrees. The locator mirrors the CLI, including
  relative folders, `CLAUDE_CODE_PROJECT_DIR_NAME` and the hash added to long project
  paths. A miss reads the worktree environment once, then searches all projects.
- Agent SDK helpers only read the backend's folder. Pass them
  `ClaudeTranscriptStore` for a conversation saved elsewhere. `getSessionMessages`
  omits everything before a compaction, so it is only a last resort.

Codex runs one app-server for all worktrees, so its home is the same everywhere.
Archiving a thread moves it to `archived_sessions`, which is searched too.

## Slow shells and resource tuning

Warm global/worktree reads normally return the last successful environment immediately,
including while a background refresh is queued or running. New desktop terminal
shells and project scripts that rely on captured login exports await a worktree refresh
even within the usual cache interval. Concurrent launches in the same worktree
share the capture. A warm launch can use its cached environment if the refresh
fails, cannot enter the queue, or exceeds the caller deadline. Failed refreshes
retain that environment. Failed cold captures are throttled to avoid repeated
shell launches. Cold callers have a deadline across global and worktree setup;
cancelling a caller stops its later work without killing a capture shared by
other callers. Captures already started may finish and warm the cache.

On Windows, the backend reads machine and user `Path` entries at startup,
every five minutes and before an explicit model refresh. Concurrent backend reads
share a single profile-free PowerShell query with a three-second timeout.
Inherited paths keep their priority. Each successful read replaces the
previous registry additions, ignoring relative directories and duplicates.
Failures keep the last usable PATH. A change invalidates executable lookups
and applies to new processes. Running agents keep their existing environment.

New desktop terminal launches also check the registry directly through
`windows-path.ts` unless the profile overrides or removes `Path`. The selected
interpreter handles shell startup files in the terminal.

Waiting captures are bounded separately from active processes. Required cold
reads run ahead of background refreshes; global setup has reserved admission.
An overloaded or expired required queue request fails with a retryable setup
error. Optional queued work can be dropped on eviction or overload. No queued
job starts after its queue deadline. The cache uses both an LRU entry limit and
a quota charged by serialized environment bytes; this quota is not a JavaScript
heap measurement.

The backend reads these launch settings once. Invalid or out-of-range settings
fail startup with the setting name and bounds, without echoing its value.

| Setting | Default | Allowed range |
| --- | ---: | ---: |
| `ELEVENEX_SHELL_CAPTURE_TIMEOUT_MS` | 15000 | 1000–120000 |
| `ELEVENEX_SHELL_QUEUE_TIMEOUT_MS` | 5000 | 100–30000 |
| `ELEVENEX_SHELL_COLD_WAIT_MS` | 20000 | 100–120000 |
| `ELEVENEX_SHELL_BOOTSTRAP_WAIT_MS` | 8000 | 0–30000 |
| `ELEVENEX_SHELL_CAPTURE_CONCURRENCY` | 2 | 1–8 |
| `ELEVENEX_SHELL_MAX_PENDING_CAPTURES` | 128 | 1–1024 |
| `ELEVENEX_SHELL_CACHE_ENTRIES` | 256 | 16–2048 |
| `ELEVENEX_SHELL_CACHE_BYTES` | 16777216 | 1048576–134217728 |

Capture time includes account lookup and shell startup/shutdown. Backend
readiness waits only for the bootstrap budget; a longer capture continues in
the background. A cold caller reaching its wait budget receives a preparing
error and can retry after startup completes. Raising a capture timeout does
not raise HTTP/IPC request deadlines or replay any agent prompt.

Local and SSH desktop launchers preserve only these named tuning settings from
their own launch environment. For SSH, configure the remote process environment;
exports on the Mac are not automatically forwarded. Restart the desktop/local
backend or the remote daemon to apply changed launch settings. Login-shell
exports discovered after launch do not change the budgets for that process.

In SSH mode, agent CLIs and their authentication belong to the remote
backend host. A CLI installed on the desktop Mac is not available to the remote
backend. Install the desired CLI there, or configure `ELEVENEX_CODEX_BIN` /
`ELEVENEX_CLAUDE_BIN` in the backend's environment for a custom executable path.
Refresh the agent models after changing the installation or shell configuration.

On Windows, if the backend's inherited PATH no longer locates Claude Code
after an update, Elevenex also checks `%USERPROFILE%\.local\bin\claude.exe`
and then `%ProgramFiles%\Claude Code\claude.exe`. An explicit
`ELEVENEX_CLAUDE_BIN` path takes precedence. If discovery fails, the picker
can still show the last successful catalog. For other installation locations,
add the directory to the Windows PATH and refresh models, or set the override
before launch.

FNM's [shell initialization](https://github.com/Schniz/fnm/blob/master/src/commands/env.rs)
creates a unique `fnm_multishells/<id>/bin` directory per POSIX shell
(`fnm_multishells/<id>` on Windows). Exact PATH deduplication cannot prevent these
from accumulating. Environment assembly retains only the first FNM multishell
entry, preserving PATH priority and all ordinary tool directories. This also
repairs already inflated inherited paths. Worktree captures take priority over
the global PATH so project-specific Node versions still apply. No directories
or version-manager files are deleted.

`subprocess-environment.ts` tracks projection ownership and checks captures and
assembled child environments before use. The conservative budget is 128 KiB
including string terminators and pointer overhead, with at most 64 KiB per
entry, leaving room for command arguments and provider-added settings. This is
an environment budget, not a guarantee that arbitrary argument lists fit the
host's exec limit. Oversized captures/projections retain the last good state;
oversized caller overrides fail explicitly without truncating or dropping
credentials. Diagnostics include only counts, byte sizes and up to five bounded
variable names, never values. Normal Git/agent configuration and credentials
continue to flow through the existing environment builders.

Backend source edits require restarting `pnpm desktop:dev` to rebuild its engine.
A renderer refresh does not update backend code or an already running agent.

## Git versions and performance

Current, maintained Git releases are the primary target. Install a current,
security-patched Git on the machine running the backend, including SSH servers.
Elevenex uses that machine's Git and normal repository configuration; it does not
bundle a second Git or require administrator access to run. Worktree login-shell
environments can select a different Git, so capabilities follow the effective
PATH rather than a single global version assumption.

Git 2.25 is a **best-effort legacy target** for basic repository discovery,
initialization, worktree listing, and task lifecycle operations with ordinary
file-backed refs and paths. This is not a promise that every feature or newer
repository format works with Git 2.25. Versions below it are untested. Supporting
legacy Git must not reduce modern Git's correctness, capabilities, or throughput.
When a future capability has no small, safe fallback, explain which operation
needs an upgrade rather than implementing a second Git engine or silently
returning incomplete results.

### Command selection and caching

`git-capabilities.ts` coalesces version discovery by effective PATH, PATHEXT,
Git helper path, and cwd when PATH contains relative entries. Successful probes
are cached for five minutes in a bounded 64-entry LRU; failures are evicted.
PATH changes select a fresh entry, and an in-place upgrade is recognized after
expiry or a backend restart. Probes have a five-second subprocess deadline.
They run only for operations that choose different command forms, never for
routine status reads. Prefer a documented native capability; select a fallback
only for a known lack of support, not arbitrary command failures. Never retry
mutations automatically after an unknown outcome.

| Operation | Modern behavior | Legacy behavior |
| --- | --- | --- |
| Repository discovery | One `rev-parse` query, paths resolved against the physical cwd; concurrent cached discovery is shared | Same process count; avoids the unnecessary Git 2.31 `--path-format` requirement |
| New repository | `init --initial-branch=main` on Git 2.28+ | `init`, then `symbolic-ref` before the first commit |
| Worktree listing | `worktree list --porcelain -z` on Git 2.36+, preserving embedded newlines in paths and lock reasons | Line-delimited output for ordinary paths |
| Task status | One porcelain-v2 query returns branch, commit, dirty state and conflicts; skips unused ahead/behind traversal and rename detection | Same query works on Git 2.25; no version probe or three-command fallback |
| Default branch | One bounded candidate-ref query and one remote configuration query; no per-candidate process or branch subjects | Same command count and selection order |
| Ref snapshots | Loose/packed refs retain the existing filesystem cache; reftable uses native metadata queries and table-stack version invalidation | Existing file-backed ref reads |

Git 2.25 omits lock status from worktree listings. If Git refuses to remove a
locked registration during recovery, the task keeps the registration and offers
a checkout at the saved revision.

Reftable's on-disk `HEAD` is a compatibility stub, not the real branch. Native
reads preserve branch names, detached/unborn HEAD, linked-worktree isolation and
remote ref updates. Snapshots coalesce concurrent requests and recheck changed
table lists, with a fixed 1.5-second verification deadline that cache hits do
not extend. Native remote ref results are shared only while in flight, so a
consumer retaining a snapshot still observes subsequent fetches. Worktree cache
release also clears its reftable snapshot. Never convert modern ref storage to
loose files merely to accommodate an older reader.

### Refreshing a task base

Task setup and Changes share one fetch per physical repository and tracking
ref. Opening New task can start it ahead of checkout. Background attempts
back off from two to thirty minutes on repeated failures. An active fetch
has a 90-second idle timeout and a 15-minute total deadline. Review waits up
to eight seconds and lets the fetch complete in the background. Task setup
waits without holding the checkout lock. Cancelling one caller preserves the
fetch for other waiters.

When a fetch fails, the engine can offer the saved commit with its age. Only
an explicit choice uses that revision. The chosen commit is saved with the task
before preparation resumes. A later fetch cannot move that checkout to a new
tip. Changing the setup target clears the earlier choice. The cooldown history
retains at most 4,096 repository and ref pairs. Bounded diagnostics with URL credentials
redacted rotate under the engine data root in `logs/git-refresh.log`.

### Repository tuning

Git's own enabled commit graphs, multi-pack indexes, untracked caches, supported
filesystem monitors, index optimizations and checkout settings remain available.
Background reads disable optional index writes to avoid competing with agents;
idle, unassigned managed checkouts may persist index caches explicitly. Newly
created clean worktrees avoid an immediate redundant full status scan, and pool
allocation prefers a free checkout closest to the requested commit.

Do not force `checkout.workers`, `feature.manyFiles`, sparse checkout, partial
clone, ref formats or maintenance schedules globally. Parallel checkout can help
SSDs/NFS but hurt spinning disks or small machines; settings must respect the
filesystem, other Git clients and concurrent tasks. Maintenance and monitor
daemons have independent resource lifetimes and are not work for a UI poll.
The existing `benchmark-change-review.cjs --tune` option changes only disposable
fixtures. Use measured workloads before adopting automatic tuning.

References: [Git status performance](https://git-scm.com/docs/git-status#_untracked_files_and_performance),
[parallel checkout](https://git-scm.com/docs/git-config#Documentation/git-config.txt-checkoutworkers),
[reftable storage](https://git-scm.com/docs/reftable).

### Validation

`scripts/test-git-runtime.mjs` runs the focused backend regression slice with an
explicit Git executable. It uses a temporary shell/PATH so normal per-worktree
shell captures cannot silently replace the selected Git during the run. Fixtures
are disposable, global/system Git configuration is excluded, and no personal
repository or installed Git is changed. This POSIX runner covers local Git
operations, not HTTPS/SSH authentication or packaged desktop startup.

```sh
node scripts/test-git-runtime.mjs /usr/bin/git
node scripts/test-git-runtime.mjs /path/to/modern/git --modern
```

`--modern` requires a real Git with reftable support (Git 2.45+) and enables
native reftable and NUL-delimited worktree tests. The legacy run explicitly
skips these modern-only cases. The Git regression workflow runs both the
runner's maintained Git and a pinned legacy binary. Regression assertions cover
subprocess counts, in-flight sharing, branch/commit changes, index persistence,
conflicts, unusual paths and lifecycle recovery. Store per-run timing, trace
and test logs under ignored `artifacts/`; do not append validation histories here.

`node scripts/benchmark-task-git.cjs apps/backend/dist artifacts/task-git.json`
compares the previous and current status/default-branch command sequences on a
disposable 5,000-file, 602-branch, 401-commit fixture. It alternates ten samples per
implementation, checks equivalent results and unchanged Git configuration, and
reports median latency plus Trace2 subprocess counts. Compile the backend first;
timing depends on the host, filesystem and effective Git selected by its shell.
The fixture also measures 5,000 changed files. Porcelain v2 carries more data
than v1 for very dirty checkouts, so fewer subprocesses do not guarantee lower
latency in every case. Preserve the single-command branch/commit/status snapshot
and measure both clean and dirty workloads when changing this path.
