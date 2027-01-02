# Production machine flow

The lazy application route composes the existing MachineHome, MachineLaunch,
AddMachine and title island components with the connected workspace. Their supplied-data APIs
remain usable independently.

An SSH installation failure with action `review-smart-app-control` opens a review by
itself when somebody just asked for that machine (`MachineLauncherService.blocked`), also
after **Try again**. A machine that is lost in the background is only announced in the title
island. The review also opens on card activation and from error details. The dialog
shows a fixed, selectable PowerShell command on request. Only the clipboard
bridge receives that text. Changing the destination or recovering closes the
review. Exercise it with `scripts/desktop-capture/scenarios/machine-smart-app-control.mjs`
against the component preview.

| Owner | Responsibility |
| --- | --- |
| Desktop `machines/MachineApplication` | Ordered per-window lifecycle/directory snapshots, validated window intents, ready-machine completion |
| Desktop `machines/MachinePreferences` | Atomic, monotonic first-run flag; flush before application shutdown |
| Desktop `RemoteManager` / `BackendManager` | Existing SSH leases, recovery, authentication, engine installation and processes |
| `MachineConnectionService` | Typed preload calls, subscription lifetime, ordered snapshots and stale-bootstrap rejection |
| `ConnectAccountComponent` | Account dialog, device verification, server enrollment and revocation review |
| `MachineLauncherService` | Selected/pending/open view, coalesced selections, last-intent guards, workspace preparation acknowledgement, ready-card settling and cancellable launch timers |
| `SshSetupService` | One unfinished host draft, debounced/bounded suggestions, validation and save/connect intent |
| `RemoteChallengeDialog` | Transient credential/trust UI, expiration and secret clearing |
| `MachineApp` | Window composition, retained modals, title island, update/recovery presentation |
| `MachineWorkspace` | Connected AppShell composition, scoped feature providers, the [start chat](../../start/README.md) and its handover, side-view shells |

Home starts passively. Selecting a machine starts the local engine or connects
to the selected SSH or Connect machine. Returning
Home keeps this window's connection until a different machine is selected or it
is explicitly disconnected. Command/Ctrl-open sends a named new-window intent
without changing this window. In the title menu, Switch machine uses approved
account routes directly, including those also saved as SSH hosts. The current
machine and its linked alias stay out of the list. An offline account disables
remote launches while the local computer remains available. Home defaults to Connect on linked machines and preserves an explicitly
selected or active SSH route. The card menu still offers the other route. The
`account-machines.mjs` desktop capture exercises both routes and long menus.
Existing RemoteManager callers retain their default
restoration semantics; main explicitly requests passive Home for ordinary windows.

A reload of the window comes back to the machine it was on (`sessionStorage`).

The first window after the app starts goes on where somebody was. Main remembers the machine that was
chosen last (`MachineState.lastMachine`, in the machine preferences), also if it could not be reached:

- This computer opens by itself, as on the first run. Home is one step away in the title island.
- For a server or a computer of the account, Home opens with that card focused (`suggested`), so Enter
  opens it. It is never opened by itself, because that can ask for a password.

A window that joins others opens on Home.

A machine opens once it is selected and its workspace has painted, whether or not it is
ready. `pendingId` stays until it is, and `MachineApp.connecting` tells this first
connection from an outage: trust, sign-in and update questions are dialogs over the chat,
the island shows the progress, and nothing is called lost. A failure ends `pendingId` and
leaves the view open with its reason and one action. A blocked engine opens its review.

The application subscribes before reading its initial snapshot. Main revisions
order all machine data, including shared connection presence and host changes
from other windows. Other windows' credentials, challenges and context never
enter that presence directory. An opening ends only with a matching ready
BackendClient scope; readiness alone from another window cannot end that of a stale
selection. First-run completion is persisted once a machine is open and ready.

SSH suggestions read explicit aliases from the user's top-level config with
a 1 MiB read limit and eight results. They never run `ssh -G`, evaluate Match
commands or implement an alternative SSH policy. Included aliases can be typed
directly; OpenSSH resolves Includes, ports, identity files, ProxyJump and trust.
The real askpass prompt supplies the fingerprint and expiring challenge ID.
Changed-host-key failures are not bypassed by accepting a fabricated fingerprint.
Credential responses are never persisted or logged. Cancelling an in-flight host
save may leave a saved card, but cannot subsequently start its connection.

The machine view stays mounted through Home and updates, and is keyed by machine
identity when switching. An update of a machine that was open before uses
full-window GettingReady; a first connection never does. Reconnects leave
content readable with retry/change actions. The connected workspace uses the
existing BackendClientService scope and owns its bounded pages, drafts and stale
selection guards. Domain caches and project mutations stay outside the connection
service and presentational components. The workspace code prefetches when Home
is idle without instantiating task features or contacting saved servers. Selecting
a machine mounts only that candidate behind inert Home. `MachineWorkspace.preparing`
allows scope-bound navigation reads before launch; `active` separately owns
interaction. After the first render and two animation frames,
`prepared({machineId, generation})` acknowledges the paint boundary. The launcher
requires that acknowledgement before opening, and no reply of the backend. This moves first-use templates, styles and
layout out of the opening animation. Cancellation/switching rejects old
acknowledgements by candidate generation and disposes pending frames. A retained
candidate acknowledges the new generation even if reselection preceded Angular's
next render. The existing workspace remains mounted for a warm return from Home.

Home offers local, SSH and Connect machines.
Each opens the [connected workspace](../../workspace/README.md), which begins in the
[start chat](../../start/README.md) unless a conversation or goals were there before.
A new project leads to the same chat.

### Elevenex Connect

The Home header and the open machine's title island lead to the same account
dialog. Main opens the browser and manages credentials. The renderer receives
only public comparison codes, display data and account state through the existing
ordered machine snapshots. Review binds a specific machine ID, name and code.
Switching accounts or changing that identity invalidates the review. Revoking a
machine also cancels a pending launch or returns an open window to Home.

Signing in lets an approved device access computers that have opted in to
sharing. It never makes that desktop available for inbound access. Choose
**Add this computer** on Home or in Account, then confirm the shell access
grant in the native dialog. **Stop sharing** is available even offline. It
keeps the account signed in. Both actions bind the current local device ID
and wait for main’s authoritative sharing state.

Only shared devices get a Connect card or switch target. Account also lists
approved devices with **Access only** so they can be revoked. Marking a device
approved does not itself publish it. A Linux service that publishes its server
role uses the server icon, including on computers with no saved SSH entry.

After connecting to a supported Linux server via SSH, choose **Add to account**
from its card menu or island panel. The dialog explains persistent access before
starting enrollment. A server approval requires a matching pending code from
the SSH session. `machineCards` combines only explicitly linked SSH and account
identities at the saved SSH position. The menu exposes both routes and preserves
each route's separate workspace identity.

The provider artwork in `public/connect` comes from the
[Google sign-in assets](https://developers.google.com/identity/branding-guidelines)
and [GitHub brand toolkit](https://brand.github.com/foundations/logo).
The images ship locally and follow the renderer theme.

### Preview

`preview/machine-startup-*` supplies a deterministic platform for the **production
composition**, outside its production import graph. `/machine-startup` exposes
controlled readiness, trust, sign-in, errors and recovery. Native regression:

```sh
pnpm desktop:capture scripts/desktop-capture/scenarios/machine-startup.mjs --url http://127.0.0.1:4310 --timeout 180
pnpm desktop:capture scripts/desktop-capture/scenarios/connect.mjs --url http://127.0.0.1:4310 --timeout 180
```

`/machine-startup?standalone` hides the gallery controls for the Connect
scenario. It uses synthetic identities and platform events to exercise keyboard
focus, comparison codes, revocation, stable presence, linked routes and recovery
without requiring a production account or touching an SSH server.

Use the existing machine motion/onboarding scenarios for detailed primitive
geometry and interruption checks. Unit tests cover snapshot races, launch
cancellation, repeat/last selections, credential cleanup, persistence and IPC.

`scenarios/machine-first-open.mjs` additionally checks first/warm launches,
the first run without Home, workspace creation before animation, writing before the
engine is ready, reversals and narrow reduced motion in both themes.
It records native frame intervals and long animation frames as diagnostics,
without imposing a hardware-independent FPS threshold.

Preparation failures show in the open chat and on their machine card, with a stopped
progress value and retry action. Only host-trust errors use the safety tone; the Home island stays
amber. The launcher retains the last observed progress through a failed snapshot
and clears errors when preparation restarts. Main's raw diagnostic remains in the
machine's last status; the card uses its first sentence. Failed preparation no
longer duplicates the card with a global toast. Unavailable window/IPC operations
still report their owning operation's error.

Failed cards with a diagnostic expose **View error details…** in their menu.
`MachineActions` snapshots the selected message without retrying the connection,
and retains it through the modal's exit even if the machine recovers. The dialog
renders plain selectable text in a bounded scroll area; ModalLayer owns focus
trapping, Escape, interrupted transitions and return to the menu trigger.

On Home, the island prioritizes failures and preparation and points at the
relevant card. After Change, a still-connected current machine supplies Back;
clicking runs the normal ready-machine launch again. Rest opens Find, or points
at the local card on first run. The machine panel remains the island's action
inside an open workspace. Command/Ctrl+O belongs to the owning window and is
inactive while a machine or modal is open.

An observed server error remains on its card after selecting another machine,
until that destination starts preparing again or becomes ready. Shared directory
snapshots also expose preparation/failure without contacting servers from Home.
The memory is scoped to the launcher and discarded when its owner is destroyed.

`MachineActionsService` owns Home's menu, retained edit draft, native identity
choice, optimistic removal and at most three Undo notices. ConnectionService
remains the typed, window-scoped platform adapter. Name/color changes persist
without touching connections. A changed host/user/port/identity invalidates old
selects, retires the shared transport and checks the new destination on Home;
it never creates a pending launch. Other connected windows reacquire their lease.

New named machine IPC operations leave legacy `saveRemoteHost` / `removeRemoteHost`
semantics intact: those continue to require an idle host. Main validates new
payloads, the trusted sender and resource identity; SSH identity files still
require the existing native-picker grant. Local appearance shares the atomic
preferences file with first-run state and serialized writes preserve both.

Removal validates occupancy again in main. Confirmed removal closes owned leases
and forwards and returns every affected window to Home. It forgets the saved
host and local window context/forward preferences, touching no remote files or
processes. Undo uses an opaque, single-use, window-owned token retained only in
main, restores the same host ID at its saved index, and starts no connection.
Dismissal, eviction after three notices, and window disposal release Undo data.
An old token from a different window cannot restore a host or grant file access.

The reference describes forgetting an application-pinned host key. This desktop
uses native OpenSSH trust and has no separate application-pinned key to remove;
it preserves the user's SSH config and known_hosts. The confirmation therefore
names only the card and connection.

## Disconnection and recovery

An open window keeps its workspace mounted through transport loss and local
engine restarts. The island stays quiet for two seconds, then counts down,
becomes explicit after thirty seconds, and shows the transport's clock stop.
A newly actionable challenge grows once for four seconds. It never opens a panel
or focuses a credential field automatically. Escape closes the panel and clears
its transient secret; it does not cancel the SSH connection. Home's initial
connection continues to use its explicit sign-in/trust modal.

The inline SSH ask uses the actual expiring askpass challenge. Credential,
confirmation and notification prompts are supported; notifications expose no
reply button. Native trust prompts open the existing fingerprint dialog.
Changed-host-key failures explain administrator verification/known_hosts repair;
they cannot be accepted using an invented replacement fingerprint. Touch ID,
Keychain storage, six-digit auto-submit, VPN diagnosis and peer pairing are not
advertised as capabilities. Another window's challenge is identified as already
open elsewhere. One answer resumes the shared connection. Background challenges
create a bounded native notification without prompt text or credentials.

Keep reconnect copy limited to the action: one sign-in heading and a named
credential field. Omit connection-sharing explanations, repeated machine names
and generic instructions already expressed by the label. Preserve specific
server instructions and key identities when they add context.
Use the requested action for recognized credential titles: Unlock SSH key,
Enter password, Enter verification code or Enter PIN.

Main retains jittered exponential recovery (up to thirty seconds), stopping its
timed loop after ten minutes of transient failure. Wake/unlock and OS interface
or online-state changes restart only that clock stop. Interface changes, including
VPN interfaces, are observed every five seconds. Authentication, configuration
and trust failures wait for an explicit retry. `slowSignIn` means sign-in has
waited a few seconds after key acceptance, usually for a confirmation outside
the app. Cards say "Still signing in · a key prompt may be waiting" and the
island says "still signing in", with the suggestion in the machine panel. This
is a possibility, not a request, and never becomes a tall or danger island. All timers, notifications, native
listeners, HTTP reads and SSH resources retain their owning cleanup paths.

`/reconnect` composes the production window with preview-only backend/transport
replies. `desktop-reconnect.mjs` checks retained state, waiting/edit/removal,
git blocking, credential focus/clearing, host trust, elapsed escalation and
one-time recovery across both themes and narrow reduced-motion layouts. These
captures verify actual renderer behavior with mocked transport; native SSH
regressions separately verify real loopback network/process recovery.

The shell separates `panelOpen` (interaction) from `panelPresent` (visual lifetime).
MachineWorkspace keeps Code's frame and loaded Changes review through the closing
width transition, with `panelWide` preserving the outgoing feature layout. Code's `active` input becomes false immediately; `retained`
keeps the picture mounted inside the already inert region until the shell settles.
The shell freezes its inner width and opacity through exit, owns cancellation on
reopen/destruction, and releases contents without a timer when motion is absent.

## Remote engine updates

An explicit launch can wait for connected Elevenex clients to leave an older
engine. The machine dialog shows the reported count and updates as it changes.
Cancel releases the window's pending connection. Force targets the exact daemon
instance shown and can interrupt running agents, terminals and task apps. The main process
owns the SSH update negotiation and validates the selected host and instance.
