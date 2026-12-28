# Persistent task browser and streaming

## Ownership and transport

The [engine](../apps/engine/crates/browser) starts the [browser host](../apps/browser-host/README.md)
when a task needs Chromium. The host owns the profile, pages and agent driver.
Closing a viewer releases its input and display resources. The task can keep
working while the host is running. A restart can restore saved tabs and profile
data, but loses the live documents.

Desktop main reads `/api/desktop-browser/runtime/tasks/{task}/initial` and opens
the corresponding `stream` WebSocket over the engine connection. Both routes
[require native access](../apps/engine/crates/server/src/routes/browser.rs).
The engine forwards each viewer's text and binary messages over the host's
framed stdio pipes, with bounded queues and delivery receipts. Credentials
and Chromium's private CDP connection stay outside the renderer.

The [desktop stream](../apps/desktop/src/browser/remote-stream.ts) carries
commands, input, layout updates and pictures for the panel and companion
windows. A new viewer can replace the old one. Close code 4001 signals that
takeover so the previous desktop can stop reconnecting. Never replay a command
or user input after a connection loss.

## Video decision and implementation

The host sends H.264 Annex B access units to desktop main. The typed preload
bridge delivers them to the renderer for WebCodecs decoding. Each stage has
a bounded queue.
There is no MP4/WebM fragment accumulation, playback timeline, MSE buffer or frame
polling on this path. Decode requests use `optimizeForLatency`; each returned
`VideoFrame` is drawn and closed. Actual display receipts release capacity.

| Boundary | Implementation and budget |
| --- | --- |
| Capture | Existing private CDP compositor events; one latest JPEG, quality 95, adaptive resolution bounded to 1920×1440 and the H.264 level ceiling; at most 60 updates/second; static seeding only when necessary |
| Encoder | One persistent FFmpeg subprocess per visible presentation; baseline H.264, one reference and no B frames; GPU-specific low-latency profiles with libx264 `ultrafast`/`zerolatency` fallback; adaptive FPS, bitrate and thread budget |
| Local encoder I/O | Length-delimited multipart JPEG input prevents waiting for a subsequent image; encoded packet sizes use FFmpeg's private `stats_mux_pre` pipe, so output never waits for another Annex B delimiter or a container fragment |
| Delivery | Three packets for older peers; newer peers negotiate up to eight, paced by recent display latency; 3 MB per packet; pause capture and encoding when 192 KiB is queued or in flight, or when the oldest pending receipt exceeds the recent delay budget; fifteen-second stalled-viewer deadline |
| Receiver | Scoped subscription ID, strict contiguous sequence, bounded queue, cumulative display receipts; no replay after transport failure |
| Decoder | Fresh epoch begins with a keyframe; validate baseline SPS allocation bounds before decoding; one pending decode/output; two-second output deadline; close decoder and frames on replacement/destruction |

Resizing or changing pixel density replaces the encoder and sends a new keyframe
epoch while preserving the presentation's delivery sequence. Physical resolution
honors device pixel ratio within the capture cap. The reliable control lane is
multiplexed on the socket; it shares TCP congestion, so this is not a separate
network priority channel. The negotiated delivery window avoids the former one-frame-per-RTT limit. The
frame-rate policy also accounts for the window/RTT ceiling; no configuration
guarantees 60 FPS on an arbitrary device or network.

The viewer receives a JPEG first and can switch to H.264 when an encoder and
decoder are available. Each video subscription has its own ID, sequence and
display receipts. Binary events carry the tab and subscription IDs, dimensions,
decoder epoch, keyframe flag and timestamp.
An encoder failure rotates to another probed GPU or software target with a new
keyframe epoch; only exhausted candidates end the subscription and select JPEG. A decoder
failure sends an optional `decoded: false` frame receipt, replacing only that
presentation with JPEG and a fresh display identity. Ordinary five-argument frame
receipts remain compatible. No failed media request retries a browser mutation.

The browser host workspace pins `ffmpeg-static@5.3.0` for development and
capture fixtures. Its postinstall downloads the target platform's executable.
The desktop and the browser host that servers fetch omit that binary to keep
downloads small. They use a compatible FFmpeg on the machine or send JPEG
when none is available. The renderer cannot choose an executable path.
Redistributing FFmpeg requires retaining the upstream notices and source
references with release artifacts.

### Hardware selection and resource adaptation

| Host | Automatically probed hardware adapters |
| --- | --- |
| macOS | VideoToolbox (OS-managed encoder device) |
| Windows | NVIDIA NVENC, Intel QSV, AMD AMF, hardware Media Foundation |
| Linux | NVENC, QSV and VA-API render nodes, V4L2 M2M where available |
| Any host with a compatible FFmpeg | Software libx264 fallback |

The selected FFmpeg must actually include the encoder and have access to a working
driver/device. Discovery checks the managed binary, an optional administrator
override and compatible absolute PATH entries (at most three distinct binaries).
Each `-encoders` query is bounded; compiled-in names alone grant no capability.
Selection coalesces a page-free synthetic JPEG encode, requires immediate IDR and
baseline SPS output, then decodes that access unit to a fixed 16×16 RGB result.
No real page enters probes or capability caches. FFREPORT file output is stripped.
Positive results cache for five minutes, failures for thirty seconds; session
failures are excluded for that presentation. New presentations can retry after
cooldown without interrupting working streams to benchmark a recovering driver.
Bounded multi-device enumeration and active-device counts prefer less occupied
hardware; failed hardware can fall through to another adapter or software.

The [browser host](../apps/browser-host/src/chrome) splits video work across these modules.

* `video-profiles`: fixed, validated argv and upload formats per encoder.
* `video-catalog`: executable/device discovery, coalesced probes and cooldowns.
* `video-resources`: CPU affinity/quota, available memory and sampled CPU load.
* `video-host`: application-owned catalog, device occupancy, encoder lifetime
  and FIFO work admission shared across tasks/windows.
* `video-quality`: presentation feedback, resolution/FPS/bitrate selection,
  macroblock/level limits and recovery hysteresis.
* `video`: stream ownership, keyframe epochs, delivery window and cancellation.

Software can use the configured resolution ceiling at up to 30 FPS; hardware
can reach 60 FPS. Concurrent views share a pixel-work budget. Relative resolution
tiers preserve narrow/tall text views, with no blanket 720p software cap. Sparse
updates retain a bitrate floor and at least two frame budgets of encoder buffering.
Low CPU quota, high load, low memory, slow encoding or growing display latency
reduce work. Resolution reduction reaches the CDP producer as well as FFmpeg,
reducing intermediate JPEG costs. The logical browser viewport and input coordinate
generation remain unchanged. Recovery waits before increasing resolution; actual
viewport changes immediately replace the encoder without retaining the old aspect.
Recent send-to-paint RTT is distinguished from excess queuing by a rolling
20-second baseline. Persistent delay reduces encoded and CDP capture resolution,
frame rate, bitrate and encoder burst size. Stable delivery allows gradual
recovery. The SSH adapter uses binary transport for the authenticated Browser
WebSocket when the bridge supports binary channels.

The host admits at most one queued encoding operation per presentation, up to 48
presentations, with one to four concurrent operations based on available cores.
CPU affinity is supplemented with cgroup v1/v2 CPU and memory limits where mounted.
Sampling happens on demand at most once a second, without a background timer.
These are conservative scheduling heuristics, not hard OS CPU/RSS quotas or a
promise of optimal performance on every driver. Capture/copies still cost CPU
even with hardware encoding. No app changes device permissions or installs drivers.

The defaults in [video-resources.ts](../apps/browser-host/src/chrome/video-resources.ts)
limit each stream to 1920 × 1440, 60 FPS and 8 Mbit/s. The host adjusts quality
to the available resources.

### Remaining capture and network boundaries

CDP supplies compressed still images, so this implementation still incurs JPEG
capture/decode before video encoding. It substantially reduces network traffic
for repeated content, but is **not a zero-copy capture pipeline**. The next real
CPU improvement is a native raw/compositor capture producer feeding the same
encoder/delivery boundary, with explicit per-platform packaging and sandbox tests.
Do not inject a capture script/bridge into arbitrary sites, weaken the task network
policy, or silently adopt recording APIs that buffer output to obtain that change.
Hardware adapters run only after a bounded real encode/decode probe. Actual
NVIDIA/Intel/AMD/ARM device and Windows/Linux runtime validation require those
hosts; macOS checks do not establish successful operation on other GPUs.

WebRTC is the next transport only when an authenticated direct UDP or TURN path
is provided. Keep signaling on this reliable control channel, define ICE/TURN
credential ownership and egress policy, and reuse the same task/viewer contract.
Putting WebRTC inside the same TCP SSH tunnel preserves its blocking behavior.
WebTransport also requires a new QUIC/UDP listener and does not solve the current
SSH deployment constraint. Neither transport is advertised as implemented.

## Browser host provisioning and startup failures

The browser host has a `setup` subcommand that can check Chromium independently
of a running engine.

Run it on the **machine whose engine runs the browser**, as the same user, with the
folder that the engine uses. Setup downloads the locked Playwright Chromium
when absent, then verifies a disposable sandboxed browser can render and capture
a page using the same security/extension launch options as task browsers. Linux
also needs fontconfig and a usable system font. `--check` performs verification
without installing a browser or system packages. Both modes leave task profiles
and live browsers alone.

```sh
# On a server, after an agent asked for a browser there once.
cd ~/.elevenex/server/current/browser-host
node main.cjs setup --data ~/.elevenex/server/data/browser --check
```

What an agent is told when its browser cannot start contains this command with the
right paths for its machine. A [server](../apps/desktop/REMOTE_DEVELOPMENT.md#browser-and-apps)
gets the browser host when it is needed for the first time, which needs Node.js 22 or newer.

### Explicit Linux system provisioning

When libraries, fonts or AppArmor permission are missing, setup prints a separate
administrator command. Run that command deliberately, then repeat `--check` as
the account running the engine. Its `--system` mode requires an explicit `--data` because
sudo can reset the environment. It never downloads or executes Chromium as root,
changes task data ownership, or claims that a root-run browser is ready.

On apt-based distributions it selects available original/t64 package names and
installs only missing packages from a small Chromium library/font set. GTK, Xvfb
and a display server are not required. Other distributions receive package-manager
guidance instead of an attempted apt installation. Packages remain host-managed
and receive normal distribution security updates; no private copies of shared
libraries or replacement libc are installed.

If Ubuntu's AppArmor user-namespace restriction is enabled, system setup installs
an attachment for the **exact canonical managed Chromium executable**, with a
stable path-derived profile name. It grants `userns` while retaining Chromium's
own sandbox. There is no home-directory-wide wildcard or global sysctl change.
Unsafe policy metacharacters in paths are rejected; ordinary spaces and Unicode
paths are supported. Policy files are compiled before atomic publication, loaded
explicitly, and rolled back on load failure. Symlinks and administrator-owned
files are refused. Local administrator additions belong in
`/etc/apparmor.d/local/<profile-name>`. A new Chromium executable path requires
setup again; policies for other versions/installations are left alone.

### Diagnosis and compatibility

Browser downloads do not include Linux shared libraries. After a launch failure,
the actual executable's bounded `--version` probe determines whether its loader
is missing libraries; only then is bounded `ldd` output consulted. A working
loader is not rejected because `ldd` alone disagrees (for example with nix-ld).
Only validated, bounded library names and fixed diagnostics reach viewers; raw
Chromium argv, proxy information, page output and task profile paths do not.

Root, AppArmor and other OS/container sandbox restrictions are distinct errors.
The sandbox is never disabled automatically or through a setup flag. Seccomp,
user-namespace and container restrictions beyond the scoped AppArmor permission
remain administrator decisions. `--system` completion means provisioning finished;
only a successful normal-user rendering check establishes browser readiness.

Startup prefers the app-owned distribution, then an existing Playwright cache
(respecting `PLAYWRIGHT_BROWSERS_PATH`), then the existing system Chrome fallback.
It downloads only when neither Chromium distribution exists. Reload retries
explicitly after a host repair. Full Chromium remains necessary for Elevenex's
extension-backed WebAuthn; the existing system Chrome fallback retains platform
and enterprise-policy limitations. Do not substitute a headless-shell binary
without verifying those features. Basic fonts do not guarantee coverage for every
language; install additional distribution fonts as needed.

Use [Playwright's supported platforms](https://playwright.dev/docs/intro#system-requirements)
and [container guidance](https://playwright.dev/docs/docker#recommended-docker-configuration).
Older releases and other distributions are best effort. A newer libc requirement
calls for a supported OS/image, not replacing host libc or pinning an obsolete
browser. The provisioning/diagnosis separation follows
[T3 Code's host setup](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/cli/browser.ts),
with exact-path policy attachments and actual sandboxed rendering verification.

## Testing

From the repository root, run `pnpm --dir apps/browser-host test` for the
host and `pnpm desktop:test` for the desktop and renderer. The
[interaction audit](task-browser-remote-audit.md) describes the regression
cases for capture, input ordering and stale receipts. For a live preview,
follow the [capture guide](../scripts/desktop-capture/README.md) with
`scenarios/browser-stream.mjs`.

## Research

* [FFmpeg codecs](https://ffmpeg.org/ffmpeg-codecs.html),
  [FFmpeg packet statistics](https://ffmpeg.org/ffmpeg.html#stats_005fenc_005fpre),
  and the [managed runtime](https://github.com/eugeneware/ffmpeg-static) establish
  the encoder configuration, packet-boundary sideband and distribution boundary.
* [WebCodecs](https://www.w3.org/TR/webcodecs/) defines asynchronous codec support,
  decoder lifetime, latency optimization and explicit frame resource ownership.
* [RFC 8835](https://www.rfc-editor.org/rfc/rfc8835.html) describes WebRTC's
  transport/connectivity requirements. The current SSH tunnel supplies no UDP path.
* [Selkies architecture](https://docs.selkies.io/latest/component/) demonstrates
  that video codecs and media transport are independent choices; adopting its
  capture/server stack would be a separate deployment and security decision.

* [T3 Code stream source](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/preview/ServerBrowserStream.ts)
  demonstrates persistent streaming, bounded replacement frames and paced receipts.
  This implementation uses Elevenex's existing transport/domain boundaries rather
  than adopting T3's Effect runtime or its deployment/security assumptions.
* [Chrome DevTools Page protocol](https://chromedevtools.github.io/devtools-protocol/tot/Page/)
  defines screencast events, acknowledgments and still capture. APIs used here are
  also checked against the locked Playwright/CDP types.
* [Playwright persistent context](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)
  documents browser-profile storage and context ownership.
* [Browserless session management](https://docs.browserless.io/baas/session-management)
  distinguishes reconnecting to a live browser from persistent profile restoration.
  The host keeps these profiles on the task machine.
