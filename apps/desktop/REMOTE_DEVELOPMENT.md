# Servers

A server is a computer that runs the engine for somebody who sits elsewhere. The
app brings one file to it, starts it and talks to it through one channel: the
standard input and output of a program that SSH started, or a connection of
[Elevenex Connect](src/connect/README.md). The engine is the same program that
runs inside the app, see its [architecture](../engine/ARCHITECTURE.md#servers).

A server needs SSH (or Connect), Git, and the agents you want to use. Nothing is
compiled there and nothing has to be installed first. The Linux engine is a static
file for x64 and arm64 and runs on every distribution, also on Alpine.

## Bringing the engine

`remote/install.ts` is one script for POSIX shells and one for Windows PowerShell
5.1. The command line is only `sh -c 'IFS= read -r script; eval "$script"'`; the
script itself is the first line of the input. It must stay inert for every shell
that may parse it first: the account's login shell (sh, bash, dash, zsh, ksh, fish,
csh/tcsh, BusyBox) and, on Windows hosts, cmd.exe or PowerShell. cmd acts on `<`,
`>`, `|` and `&` before it runs anything, so a redirection there would hide the
"sh not found" that selects PowerShell. `read` stops exactly at the end of the line,
where `head -c` may read further and swallow what follows.

```text
 app                                     server
  │ script ───────────────────────────►  which system is this?
  │ ◄──────────────────────── platform
  │ version, checksums, address ──────►  is that version here?  yes: start its bridge
  │ ◄─────────────── download / upload   no: fetch it from GitHub, or else from the app
  │ file (only for an upload) ────────►  check, unpack, check, try, move into place
  │ ◄───────────────────────────ready
  │ ◄══ the bridge of the engine has the connection now ══►
```

- The app knows the checksum of every engine that was published with it
  (`dist/engines.json`, `remote/release.ts`). The server checks the packed file and
  the program. It never trusts a checksum from the place the file came from.
- A server downloads from GitHub itself, with curl, wget or PowerShell. If it cannot, the app
  downloads and uploads without asking. Its copy serves other servers as well.
- A version is complete or not there: it is tried (`version`) in a new folder and
  renamed. Nothing else is changed, so several apps can do this at once.
- What went wrong has a word (`failed:space`, `failed:run`, …) and `setup.ts` a
  sentence for it.

Output of the account's start-up files may come before the script's; its lines carry
a random number. Terminal styling is removed before they are read. The shell that a
saved host accepted is remembered in `remote-settings.json.remote-shells.json`,
keyed by a digest of its host, user, port and config file, so a Windows host is
not first sent the POSIX command (an extra login, agent approval or OTP) on each
launch. It is a hint only: the other shell is still tried when it fails.

### What is where

`~/.elevenex/server`, on Windows `%LOCALAPPDATA%\Elevenex\server`:

| Path | What it is |
| --- | --- |
| `engines/<protocol>-<time>-<digest>/` | One version, never changed. `browser-host/` and `app-host/` appear when an agent first needs them |
| `current` | Leads to the newest version, for people and services |
| `data/` | Projects, tasks, conversations: of the one engine that runs at a time |
| `run/` | The key, the socket (on Windows a named pipe), and what is needed while an engine starts |
| `connect/` | Identity and service for [Elevenex Connect](../../docs/linux-server.md) |

Development uses `server-dev/<number of the checkout>` instead and never touches the
data that people work with.

To take it all off a server, run
`~/.elevenex/server/current/elevenex-engine uninstall`. It refuses while somebody
uses the engine (`--anyway`) and keeps `data/` (`--with-data` deletes it as well).

## Which engine runs

The engine belongs to the server, not to a connection. **Losing SSH, sleep, closing
windows and quitting the app leave agents and terminals running.** It stops by itself
ten minutes after the last app, busy agent, terminal and task app is gone, and starts
again in a moment when somebody connects. A restart of the server ends it.

On an SSH connection, the packaged app asks its matching bridge to prefer the
newer engine (`bridge --prefer-update`). If the running engine is idle, the
upgrade starts immediately. Otherwise the desktop shows what is keeping it
busy. Leave that dialog open and the upgrade starts when the last other desktop,
agent, terminal or task app is finished. The bridge observes usage without
counting as a desktop. The engine checks again before stopping. There is no
need to wait for the ten-minute shutdown timer.

**Connect for now** joins a busy server for this connection if the protocols
match (`ENGINE_PROTOCOL`). Features missing from that engine stay unavailable
until an upgrade. Disconnect and reconnect to try again. **Update now** stops
work and disconnects other users. Cancel leaves the running engine alone.

The plain `bridge` command, used by older clients and the Connect service,
shares a busy compatible engine. A desktop sharing its own engine manages its
own updates. Incompatible engines cannot be joined. A newer engine never makes
room for an older one, which could be unable to read its data. Versions that
nobody used for a week are deleted.

Development wants exactly the engine that was just built (`bridge --exact`).

If the earlier Node server is still running, the bridge asks before taking over its
projects. **Cancel connection** leaves it running. **Update now** interrupts its
agents and terminals. The bridge checks the supervisor for this account and installation
again before stopping it. This includes a Node process started by an earlier update
(`handoff` on Linux and macOS) and both desktop and background supervisors on Windows.
Windows uses PowerShell and CIM to identify the process.

The importer reads the previous `desktop-remote/data/elevenex.db` beside the new
`server` directory and leaves the original in place. If it cannot get exclusive
access, startup stops. Close any earlier Elevenex clients, check which process still
has that database open on the server, and reconnect once it has stopped. Do not
delete the database or its WAL files.

`run/key` is the secret of a server: whoever can read it can use the engine. Both
sides prove that they know it without sending it. There is no TCP listener for apps.
Agents reach their tools on a loopback port with a token for one conversation each.

**An SSH agent** that a connection forwards is lent to the engine under one path that
never changes (`run/agent.sock`). When that app leaves, the agent of another
connected app takes its place. Without any, Git over SSH has to wait for one.

### Windows servers

Smart App Control and other Windows application policies can block an unsigned
`elevenex-engine.exe`, even when the previous Node runtime ran successfully. Check
**Event Viewer → Applications and Services Logs → Microsoft → Windows → CodeIntegrity →
Operational** for event 3077 naming that executable. Use a release signed by a publisher
the server trusts. The installer reports the Windows error number when available.

On error 4551, the Windows installer looks for about a second for the Code Integrity
block event of this launch. If it names Smart App Control, or if there is none to read
and Smart App Control is on, the app opens a dialog that says so. The event data stays
on the server. If another policy blocked the launch, Elevenex keeps the general Windows
diagnostic.

Smart App Control asks Microsoft about every unsigned build. A new one is usually
unknown and blocked, and can be allowed a few hours later with nothing changed on the
server. So one version can work there while the next does not. Only a signature is reliable.

The dialog suggests trying again later. An administrator can
also reveal and copy the [Windows policy change](https://learn.microsoft.com/windows/security/threat-protection/windows-defender-application-control/windows-defender-application-control)
for an interactive PowerShell session over SSH. Check the computer name before
confirming. Turning off Smart App Control affects every app on the server and
older Windows installations may need a reset to restore it. Elevenex never
executes the command. **Try again** only reconnects.

Whatever sshd starts ends with the connection and has no screen. The Task Scheduler
therefore starts the engine on the desktop of the signed-in account, also a locked or
disconnected one, so that task apps can open windows. The task has no triggers and
stores no password; `uninstall` deletes it.

When nobody is signed in, WMI starts the engine in the background. Agents, terminals
and files work, but apps cannot open windows, and credentials that need a sign-in,
such as the Windows Credential Manager, may be unavailable. The title-bar island then
shows a lock and the machine details say "Running without Windows sign-in". After
signing in, **Switch to desktop session** starts the engine again where it has a
screen. That interrupts running agents, terminals and other connected computers.

### Browser and apps

An agent that asks for a browser makes the engine fetch the
[browser host](../browser-host/README.md) that was published with it, about 4 MB, and what
that runs on: 23 to 30 MB for macOS and Windows, 61 MB for Linux, kept for later engines.
Then it downloads Chromium, unless the server has Chrome. The server needs nothing else and
nobody has to install anything, see
[what a machine needs](../browser-host/README.md#what-a-machine-needs).
`elevenex-engine try-browser` tries it out.

[Task apps](../../docs/task-apps.md)
work on Linux servers with `python3`, `xvfb`, `dbus` and `ffmpeg`, and not yet on macOS
and Windows servers.

## One channel for everything

`remote/link.ts` and `crates/remote` carry many streams over the one connection: the
engine's HTTP, SSE and WebSocket traffic, forwarded ports and pages of a browser. The
frame format is described in `crates/remote/src/frame.rs`.

- **Typing does not wait for a download.** Each side measures how fast the line is and
  has only as much under way as it can take. The queue stays on our side, where a
  terminal's bytes overtake a file's. Each stream has a window of 512 KiB, so one that
  nobody reads stops only itself.
- Confirmations travel with other data where possible. SSH's connection uses Nagle's
  algorithm, and a small packet of their own would hold back the next answer by 40 ms.
- A link that breaks loses its bytes. Streams of the engine continue at a cursor: the
  chat by event, a terminal by byte. Nothing that changes something is ever sent twice.

`remote/transport.ts` gives the rest of the app a loopback port for the engine. Every
connection to it has to begin with the secret of this app, so other programs on the
computer cannot use it. Forwarded ports bind **127.0.0.1 only** and lead only to
loopback ports of the server.

Terminal-created automatic forwards use `remote/terminal-forwards.ts` instead.
The desktop hashes the saved host ID, exact numeric loopback target and remote
port with SHA-256; the first unsigned big-endian 32 bits select a preferred port
in 20000–29999. Initial allocation tries up to 64 consecutive candidates with
wraparound, skipping saved/in-flight assignments and retrying only `EADDRINUSE`.
It binds the actual tunnel, without a separate availability-check socket.
This range is an allocation policy, not a system reservation.

The successful assignment and automatic definitions (including their IPv4/IPv6
target) are atomically persisted in `remote-settings.json.terminal-forwards.json`
beside the existing settings. The original settings format is unchanged for
older releases. Persistence failure closes the new listener; corrupt sidecars
require repair rather than silently changing established URLs. Missing sidecars
are supported. Existing auto forwards adopt stable allocation on their next
explicit terminal opening; manually chosen local ports and generic port-0
forwards retain their defaults.

Assignments survive reconnects, desktop/website restarts and removal/recreation
of a terminal's saved forward, provided its saved host and remote endpoint stay
the same. An occupied established local port reports a conflict without remapping;
Retry reuses that port, or remove the forward and add an explicit local port.
Assignments are device-local, and changing the remote listening port identifies
a different service. Multiple windows opening the same endpoint share one
listener with independent leases; the last owner closes it. Explicit retry
recreates the shared listener and updates every owner. A target change replaces
only that window's lease. Connection replacement awaits old listener cleanup,
and callbacks from retired attempts cannot update the new listener.

Host progress reaches only windows selecting that host; draft and forward
updates reach only their owning window. Unrelated windows do not repeatedly
receive cloned context snapshots during a download or typing burst.

## Using OpenSSH

`remote/manager.ts` owns saved hosts, what each window has selected, drafts and
forwards. Each saved host has one `RemoteConnection`, which owns signing in, setup,
health and recovery.

`remote/ssh.ts` launches the installed **OpenSSH client** and lets it resolve its
normal user and system configuration. There is no app implementation or whitelist
of SSH settings, and no extra `ssh -G` evaluation during connection. A selected
custom config uses `-F`, through a private Include-only file: some clients embed
the `-F` pathname unquoted in ProxyJump commands, so this indirection preserves
chosen paths containing spaces or shell syntax. As with native `ssh -F`, a custom
file replaces default user/system configuration. Config files are trusted
executable configuration: Match exec, ProxyCommand and enabled LocalCommand can run programs.
On macOS and Linux the client runs with the user's interactive login-shell
environment, captured once at launch (bounded, refreshed in the background), so
those commands find the same PATH and agent variables as in a terminal even when
the app was opened from Finder, the Dock or a launcher. If the capture fails or
times out, the inherited environment plus common install directories is used.
csh and tcsh run the capture with `-c` only (they reject `-l` with other flags
and read `.cshrc` anyway). A shell that cannot run it (another syntax, a broken
rc file) falls back to the account's passwd shell, then `/bin/zsh` on macOS or
`/bin/bash`, then `/bin/sh`, all within the same deadline.

On macOS 15 and later, Local Network privacy applies to the app and every
process it starts, including `ssh` and ProxyCommand tools. A terminal has its own
permission, so a host that works there can still be unreachable from the app.
While access is off, a connection to a LAN address fails at once with "No route
to host": no packet reaches the server, so no SSH agent, key or password prompt
appears. `remote/local-network.ts` recognizes that error for a private,
link-local or on-link address (resolving a configured HostName once, bounded)
and pauses with the `allow-local-network` action instead of retrying as an
outage. The coordinator then probes that address from main, which shares the
app's permission, and reconnects as soon as access is allowed. The packaged app
declares `NSLocalNetworkUsageDescription` so macOS explains its request.
On Windows the app runs the first native Win32 `ssh.exe` on PATH, then
`%SystemRoot%\System32\OpenSSH\ssh.exe`. It skips MSYS and Cygwin builds (for
example Git for Windows' `usr\bin`), which cannot reach the Windows agent pipe
used by 1Password, Bitwarden or the OpenSSH agent service, and never runs an
`ssh.exe` from the working directory.

`-v` is also the only place OpenSSH says that a configured agent socket is
missing or broken; without it, the failure reads as a bad key file (with a
public-key `IdentityFile`, as 1Password recommends, "bad permissions"). That
fact is kept in the in-memory diagnostics, so an unreachable agent and an agent
that declined to sign (a dismissed or timed-out approval) each get their own
message instead of a generic key or configuration error.
Custom config/identity paths must come from the main-process native file picker
or an already saved host. Renderer-provided arbitrary file paths are rejected.
Selected paths are treated literally, including spaces, quotes, percent signs,
glob characters and environment-like text. Identity overrides retain precedence
over configured identities without changing the keys used by a jump host.

Connection policy follows OpenSSH configuration: aliases, Include/Match,
ProxyJump/ProxyCommand, identities/agents/certificates, authentication, trust,
DNS host verification, host-key updates, fingerprint display, forwarding, X11,
tunnels, LocalCommand, timeouts, keep-alives, retries and logging. ProxyJump
children evaluate their own matching rules. Configured user and port apply
unless the user supplies an explicit override in the saved host. The remote account's
`SSH_AUTH_SOCK` is preserved, whether supplied by SSH or a remote shell setup.
There is no separate application consent toggle. Old saved host toggles are
discarded when settings load; saved hosts retain their other settings.

Only the app's session requirements are supplied as command-line options:

- `-T`, `RemoteCommand=none`, `SessionType=default`, `StdinNull=no` and
  `ForkAfterAuthentication=no` reserve a foreground, non-PTY stdio command for
  the bridge. A configured terminal or RemoteCommand cannot replace that program.
- `ControlMaster=no` prevents this owned process from publishing a shared master
  whose termination would disrupt other sessions. An existing configured
  ControlPath is reused normally; neither its master nor its listeners are
  stopped by app disconnect. ControlPath and ControlPersist are not rewritten,
  except when a background reconnect makes no SSH progress: a master whose network
  died accepts sessions without answering them. The next attempt then uses a private
  config that sets `ControlPath none` before including the user's settings, so the
  ProxyJump client bypasses the dead master too. Attempts alternate with increasing
  waits (from 10 seconds) and never interrupt a sign-in that has started.
- Background restoration adds `BatchMode=yes` and denies UI prompts. Explicit
  connect/retry retains the user's BatchMode. Interactive asks use the app's
  SSH_ASKPASS broker; the real DISPLAY environment is preserved.
- `-v` reports login progress. The app parses it in memory and removes it
  before failure classification, so a configured `LogLevel` cannot change how
  errors are classified. A login that waits after the server accepted a key is
  usually waiting for a confirmation outside the app: an agent that confirms
  each use (1Password, `ssh-add -c`), a security-key touch or a smart-card PIN.
  OpenSSH does not report when the signature is sent, so the same wait can also
  be a slow server-side account check. After three seconds the machine shows a
  quiet "still signing in" note that a key prompt may be waiting. If the sign-in
  deadline expires there, or a confirmation is declined after the note, the
  connection pauses for an explicit retry instead of a timed retry, which would
  raise another unseen prompt on every attempt. A prompt shown inside the app,
  such as a passphrase, keeps its normal handling.

Configured LocalForward, RemoteForward and DynamicForward listeners are managed
by OpenSSH, separately from the app's managed-forward API. Conflicts and server
restrictions obey ExitOnForwardFailure: fatal failures pause with configuration
guidance, while nonfatal warnings retain native behavior. OpenSSH owns whether
configured listeners expose loopback or other interfaces. Enabled LocalCommand
runs normally; background commands must redirect their output rather than write
into the bridge's protocol stream. User-owned proxy programs retain their own
process behavior. App deadlines and cancellation still bound operations even
when an SSH configuration requests a longer wait.

Use a modern OpenSSH client (9+). macOS, Linux and Windows 11 clients have been
verified against macOS, Linux and Windows hosts. Linux uses the same POSIX
launcher. On Windows:

- `SSH_ASKPASS` is the quoted command line `"<app executable>" "<askpass helper>"`
  with `ELECTRON_RUN_AS_NODE=1`, which Win32-OpenSSH runs as written. The running
  app is already allowed by Smart App Control and App Control, unlike a helper
  built at runtime. ssh and the config commands it runs inherit that variable.
- `ssh.exe` gets `overlapped` standard handles. Win32-OpenSSH performs overlapped
  I/O on them and otherwise stalls after its first stderr write.
- The private directory holding the generated config wrapper gets an explicit ACL
  (the user, SYSTEM and Administrators). Windows ignores `chmod`, and a profile's
  Temp folder can grant other accounts access, for example through a sandbox,
  which OpenSSH rejects as "Bad owner or permissions". A user-chosen key or config
  file with such permissions gets a message that names the cause.

Git on the server is the server's own, with its own credentials and configuration. See
[the Git support and tuning policy](../../docs/git-compatibility.md).

## Developing for servers

`pnpm desktop:dev` is all you need. When you connect to a server, the app builds the
engine of this checkout for it, uploads it and starts it. That takes some minutes the
first time and seconds afterwards; edits in `apps/engine` reach the server with the next
connection. Engines for Linux, x64 and arm64, are built on every system, without Docker.
The first time needs the target and internet access:

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
```

They link against musl with Rust's own linker and need any `clang` for the C code of
SQLite and ring. `scripts/musl.mjs` finds one and fetches the headers. Build macOS
engines on macOS. Windows engines can also be cross-compiled with llvm-mingw.

| Command | What it does |
| --- | --- |
| `node scripts/server-engine.mjs linux-x64` | Builds and packs one engine, and prints what the app has to know |
| `sh scripts/try-server-engine.sh <file.gz>` | On the system it is for: installs, starts, reaches and removes it in a folder of its own |
| `node scripts/browser-host.mjs <folder>` | Packs the browser host that engines of a release fetch |
| `node scripts/browser-runtime.mjs <folder>` | Packs what it runs on, which is published once for many releases. `--check` compares |
| `sh scripts/try-browser.sh <engine.gz> <browser-host.tar.gz> [image …]` | Opens a page like an agent, here and in containers |

`reusable-build-engines.yml` builds the engines before packaging the desktop so the app
can contain the checksums. For Windows, Linux stages the executable with
`--stage-windows`. A hosted Windows runner signs it when the release has
`WINDOWS_CERT_BASE64` (a base64-encoded code-signing PFX) and `WINDOWS_CERT_PASSWORD`.
It verifies the signature and timestamp, runs `version`, then uses `--pack-windows`
to compress and hash the final executable. Without a certificate the release is
unsigned and can be blocked on protected machines. Development builds are unsigned.

## Checks

`cargo test -p remote -p server` covers the link, versions taking turns, the idle rule
and what happens when a connection breaks, with real processes. `tests/service.rs` adds a
server to an account; it runs on Linux only. In `apps/desktop/test`, `remote-link` and
`remote-install` cover the app's side, and `ssh-native` runs a real sshd with disposable
keys where there is one: trust, changed keys, passphrases, agents, jump hosts, forwards
and configuration. None of them uses personal SSH credentials.

## IPC integration

All methods are on the existing `window.elevenex` bridge. Main-frame/origin
validation, strict argument counts, field validation and sender-derived window
ownership apply to every operation. Events carry no Electron objects and return
unsubscribe functions. Environment events and challenges go only to their
owning window. Saved hosts are shared; editing/removing a host requires releasing
its active leases in every window.

```ts
const stop = window.elevenex.onEnvironmentChanged(snapshot => {
  // Render setup/recovery, context and this window's challenge/forwards.
});
const initial = await window.elevenex.environmentStatus();
const configFile = await window.elevenex.chooseRemoteSshFile('config');
const host = await window.elevenex.saveRemoteHost({
  name: 'Development', host: 'my-ssh-alias',
  ...(configFile ? { configFile } : {}),
}, null);
await window.elevenex.selectEnvironment({ kind: 'remote', hostId: host.id });
// Operations return snapshots promptly; setup progress is asynchronous.
await window.elevenex.retryRemote();
await window.elevenex.pauseRemoteRecovery();
await window.elevenex.disconnectRemote();
await window.elevenex.selectEnvironment({ kind: 'local' });
stop();
```

`environmentBackendStatus()` is the state of the engine of the selected machine;
`backendStatus/retryBackend/restartBackend` are about the local one. Main reaches the
engine of a server through `RemoteManager.backendAccess`: a loopback port and headers
with the secret of this app. An untrusted website that tries the port receives 403, and
the headers never appear in an IPC snapshot. Forwards of other ports do not carry them.
Production CSP still disallows arbitrary loopback HTTP/WebSocket access. The
[scoped backend client](../../docs/backend-client-architecture.md) uses this
system transport from main through focused typed domain adapters; its first
operation is backend info. Extend that boundary for future frontend features;
do not loosen CSP or expose a generic shell/HTTP IPC method.

Subscribe before reading a snapshot. Save selection context with
`saveEnvironmentContext(context, expectedEnvironment)` (project/task/session IDs,
draft and last event cursor). Main rejects a late update from an old environment.
Each environment has its own context. Drafts are bounded to 100,000 characters
and saved atomically in the desktop's private `remote-settings.json`. Rapid
updates coalesce to one active write and one latest pending snapshot rather than
queuing every keystroke. This is a
local recovery copy, not an offline mutation queue. Window slots are restored
in creation order on launch; a recreated connected slot reconnects without
interactive prompts. Intentional disconnect and pause persist until explicit
connect/retry. Closing a window retains its saved restore intent.

The connection snapshot distinguishes authentication, setup stage, transport
health and application readiness. `ready` requires the `ready` of a bridge that speaks
this app's protocol **and** an answer of the engine itself. Neither a live
SSH process nor an open listener qualifies. Health checks also run immediately
after native resume/unlock notifications. Timeouts bound SSH authentication,
setup stages, downloads, bridge requests and application health.
Health replies share the SSH stream with forwarded data, so on a slow link they
can queue behind a transcript or media transfer. While a connected transport
keeps delivering bytes, a delayed health reply logs `delayed` and keeps the
transport for up to 60 seconds. A silent transport is kept through about 15
seconds of missed replies, because mobile links often pause and then resume the
same TCP stream. After an address change or wake that window is about 9 seconds.
Meanwhile the snapshot stays `ready` with `transport: 'unresponsive'`, shown as
"Slow connection". Backend requests allow 30 seconds so that they outlive a stall.
Intentional pause/disconnect publishes the owning window's state before socket
cleanup or settings writes finish. That window reports no authenticated transport
and its saved forwards report `stopped`; another window sharing the host can
remain ready. Connecting windows report forwards as `waiting` until restored.

One retry coordinator uses exponential backoff with jitter capped at 30 seconds.
Transient failures retry automatically; authentication, trust, configuration and
compatibility failures pause. Only explicit connect/retry can present a challenge.
Unsupported SSH algorithms, expired/restricted accounts, denied shell execution
and invalid config environment references pause with an actionable error.
Retry now cancels stalled background authentication and queues one interactive
attempt after its owned processes finish cleanup. Setup already past
authentication can finish without restarting a download; repeated retries never connect twice.
Host trust follows the configured OpenSSH policy; the app does not force ask,
disable DNS verification or override automatic host-key updates. Trust and
confirmation replies require `yes`, null declines, challenges expire after two minutes,
and only the owning window can answer their current ID. Each attempt allows a
bounded number of interactive prompts. Passwords/passphrases pass through a fresh
authenticated loopback askpass broker, never disk, argv, diagnostics or settings.
The broker supports SHA-256/MD5 fingerprint prompts, confirmations such as
AddKeysToAgent ask, and informational agent/security-key notifications. A PIN
prompt can coexist with a notification. Closing an SSH helper cancels its stale
challenge; informational notifications require no credential response.

Every successful reconnection increments `generation`. Consumers must discard asynchronous results from an older
selection/generation and reconcile selected task/session IDs and incremental
cursors before resuming interaction. Reconnect never recreates a task/session,
replays a command or resubmits an agent prompt. A lost reply to a mutation has an
**unknown outcome**: query remote state first. Existing task creation supports
its requestId deduplication; do not assume all session/agent operations do.
Large directory, branch and history data stays behind existing bounded domain
queries; connecting/recovering performs no repository or history rescan.

`remoteDiagnostics()` returns at most 100 structured stage/code/timestamp/revision
entries. Raw SSH/agent/backend output and credentials are deliberately excluded.
OpenSSH's bounded stderr tail is classified in memory; its configured LogLevel
is retained. QUIET logging can therefore reduce available failure detail. Raw
messages never enter IPC or saved logs.
If the engine of a server does not start, `data/logs` in its folder says why, and
`~/.elevenex/server/current/elevenex-engine version` whether it runs there at all.
