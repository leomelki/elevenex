# Local GitHub Actions runners

Elevenex can send desktop builds, runtime builds and Git compatibility checks directly to repository-specific runner labels. It does not poll the runner API or require a runner-read token. A configured label queues work while its runners are offline. An unset label uses the GitHub-hosted matrix entry.

| Repository variable | Host and jobs |
| --- | --- |
| BUILD_RUNNER_LABEL | WSL Ubuntu x64. Desktop lint and tests, Linux x64 installers and eligible Git compatibility jobs. |
| LINUX_RUNTIME_RUNNER_LABEL | Linux x64 with Docker Buildx. Can reuse the WSL pool label once every worker in that pool has working Buildx. |
| WINDOWS_BUILD_RUNNER_LABEL | Native Windows x64. Runtime builds and Git checks. |
| WINDOWS_INSTALLER_RUNNER_LABEL | Native Windows x64 for NSIS installer packaging. GitHub-hosted Windows launches the locally packaged app. Leave empty to package and launch on GitHub-hosted Windows in the same job. |
| WINDOWS_RUNTIME_VERIFY_HOSTED | Set to true when local Windows Code Integrity blocks the unsigned runtime helper. GitHub-hosted Windows verifies the same locally built archive before release. |
| MACOS_BUILD_RUNNER_LABEL | Native Apple Silicon macOS. Elevenex uses `elevenex-macos-arm64` for DMG, packaged smoke test, runtime and Git checks. |
| BUILD_RUNNER_BRANCH | Optional additional trusted branch. The repository default branch is eligible automatically. |
| MACOS_BUILD_RUNNER_BRANCH | Optional trusted branch for macOS jobs only, in addition to the branches above. Use the exact branch name without `refs/heads/`. |

Pull request CI and PR preview release jobs use hosted runners. Linux ARM64 builds and release publishing also use hosted runners. Runner routing controls where jobs are scheduled. Require workflow approval for all outside contributors on public repositories. Review workflow changes before approving a fork run, because forks can specify self-hosted labels in changed workflows.

On WSL, keep the runner workspace and caches on the Linux filesystem. Provision Git, curl, xz, make, g++, zlib headers, xvfb, xauth, fakeroot, OpenSSH and the Electron GTK, ALSA, GBM and NSS libraries. Enable Chromium user namespaces for the runner account. Linux runtime packaging additionally needs Docker Buildx with a working daemon, preferably rootless and separate for each worker. The runtime still builds its native components in the glibc 2.28 container.

On Windows, install Git for Windows with Bash available to the runner, Windows PowerShell, and Visual Studio C++ Build Tools with a Windows SDK. Native NSIS builds use a short temporary dependency path and extract the uninstaller without launching the intermediate installer. Smart App Control can block the packaged executable on the local host, so the build transfers the unpacked app to GitHub-hosted Windows for its launch check. That check must pass before publishing release assets. If Code Integrity blocks the unsigned runtime helper, enable hosted verification for the locally built archive. The capture test requires an unlocked desktop, and the test logs when that part is skipped. On Apple Silicon, install the Xcode command-line tools and use a runner launched in a logged-in GUI session. Use a runner installation path without spaces and verify disk image creation with hdiutil under the runner user. A Mac shared between repositories should use a separate runner registration and workspace for each.

Every runner that packages the desktop needs [rustup](https://rustup.rs) on its PATH, because the engine is compiled there; the workflow selects the toolchain. On Windows it uses the C++ Build Tools above.

The workflows select Node and pnpm from the pinned versions and use Xcode command-line tools Python on self-hosted macOS. Other native runtime builds use Python 3.11. Local machines reuse their user pnpm and Electron caches. Hosted runners use Actions caches. Mac jobs clean generated files from the runner checkout after artifact upload, including after failed builds, and report free disk space. Keep enough space for dependencies, Electron and installer staging, and monitor the persistent caches separately.

To verify the setup, dispatch **Desktop CI** on the default or opted-in branch with **Build and verify unsigned runtime archives as well as desktop installers** enabled. Verify the runner names in the job logs and check the packaged launch, runtime verification and uploaded artifacts. Dispatch **Git compatibility** and **Git runtime compatibility** on the same branch for their platform checks. Release workflows still require their existing signing credentials.
