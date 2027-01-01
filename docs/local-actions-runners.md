# Local GitHub Actions runners

The [PR workflow](ci.md) selects jobs from changes in the proposed merge. For
branches in this repository, set the Linux and Mac labels below. Keep them
configured even when a runner is offline. Jobs wait for an available runner
with the matching label.

| Repository variable | Machine | Jobs |
| --- | --- | --- |
| `BUILD_RUNNER_LABEL` | WSL Ubuntu x64 | PR planning, desktop and engine tests, Connect and Android checks, Linux and Windows cross-builds, Linux x64 installers |
| `MACOS_BUILD_RUNNER_LABEL` | Apple Silicon Mac | Desktop helper tests, macOS engines, DMG and launch check |
| `WINDOWS_INSTALLER_RUNNER_LABEL` | Windows x64 | Browser host, Windows installer |

## Automatic PR checks

On a broad change, one Linux slot runs the desktop checks while the other
runs engine and phone checks. Either Linux slot can build the
Android debug APK. Each keeps Android tools and Gradle caches in
`elevenex-pr-android` under `RUNNER_TOOL_CACHE`. The debug signing key
stays in the job's temporary directory. See
[PR APKs](phone-build.md#pull-request-apks) before installing.
The Mac tests the desktop helper when its inputs change. PR checks do not
build the iOS app.

When checking a follow-up push, look at the **plan** job for the selected
checks. If it reuses a previous APK result, download the APK from the run
that built it. A change to the PR base invalidates the previous results.

## Manual builds and releases

Use **Desktop CI** for the full installer matrix and Windows engine tests.
Release and preview workflows build the server engines and installers.

The browser host has no native dependencies in its server archive. It builds on
Windows while the Linux runners are busy, falling back to the Linux label when
the Windows label is unset. Its job passes the archive checksum to all five
compilers. Only publishing needs to download the archive. Windows signing
depends on the Windows cross-build alone. Every installer still waits for all
five final engine checksums, including the Windows executable after its
optional signing step.

On releases the two Linux runners compile the engines first, then run desktop
checks and packaging side by side. One Apple Silicon job builds both Mac
architectures concurrently. [The Mac build script](../.github/scripts/build-macos-engines.sh)
keeps separate Cargo target directories to avoid the build lock and limits
each compiler to three jobs on the 8 GB Mac. It also runs the native helper
tests before signing credentials are prepared. Manual Desktop CI runs those
tests during Mac packaging. All release checks still gate publication.

Some manual and release jobs need GitHub-hosted runners.

- **Windows.** Smart App Control blocks locally compiled Rust programs
  on our Windows runner. Linux cross-compiles the engine and our Windows
  runner builds the installer. GitHub-hosted Windows runs the engine tests
  and launches the packaged desktop.
- **Other jobs.** GitHub-hosted runners package Linux ARM64 installers,
  try the server engines on clean systems and publish releases.

Manual Linux desktop packages use the runner's C library and need a compatible
distribution. Releases use the static engine built for servers.

## Who gets to use them

[The PR workflow](../.github/workflows/pr-checks.yml) selects runners using
the pull request's source repository. Forks run on GitHub-hosted machines.
Preview releases require a branch in this repository. A fork can change a
workflow to name our labels, so require approval for all outside contributors
and review workflow changes before approving a run.

## Setting up a machine

Node, pnpm and Rust are installed by the workflows in the pinned versions, in the folder of the runner or its user. The pnpm store lives in `elevenex-pnpm-store` in the runner's tool cache (`RUNNER_TOOL_CACHE`), outside the setup directory that gets recreated each time. Rust and everything compiled stays in `elevenex-engine` in that same tool cache, so later runs only compile what changed. The Rust cache starts over when it takes more than 20 GB, or 8 GB on a Mac, or when less than 6 GB are free. Give every runner a tool cache of its own, which is the default.

- **WSL:** keep the runner on the Linux filesystem. Install Git, curl, unzip, xz, make, g++, Python 3, xvfb, xauth, fakeroot, OpenSSH and the GTK, ALSA, GBM and NSS libraries for Electron. Enable user namespaces for the account of the runner. Use hosts authorized for Android SDK use. The workflow provisions the pinned Android tools and downloads Clang for cross-builds when needed.
- **Windows:** install Git for Windows with Bash, Windows PowerShell, and the Visual Studio C++ Build Tools with a Windows SDK. Installers use a short temporary path for dependencies, and their uninstaller is extracted without starting it.
- **Mac:** install the Xcode command-line tools, start the runner from a logged-in session, and use a path without spaces. Jobs remove what they generated in the checkout and report the free disk space. Keep about 15 GB free. A Mac shared between repositories needs a runner for each.

To verify a machine, dispatch **Desktop CI** on a branch with **Build and try the engines for servers as well as desktop installers** and look at the runner names in the logs.

Do not push changes to workflows while a release of the same branch is being built. GitHub only lets a workflow publish a commit whose workflow files are still the ones at the tip of some branch. Otherwise the last job fails with `Resource not accessible by integration`, and the newer commit has to be released instead.
