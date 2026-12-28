# Local GitHub Actions runners

CI runs on our own machines wherever they can do the job, and on GitHub's where they cannot. A job goes straight to the label in a repository variable. It waits while the runners with that label are offline, so clear the variable to use GitHub's instead.

| Repository variable | Machine | Jobs |
| --- | --- | --- |
| `BUILD_RUNNER_LABEL` | WSL Ubuntu x64 | Lint and tests of the desktop, engine tests on Linux, engines for Linux servers, browser host, Linux x64 installers |
| `MACOS_BUILD_RUNNER_LABEL` | Apple Silicon Mac | Engine for macOS arm64, DMG with its launch check |
| `WINDOWS_INSTALLER_RUNNER_LABEL` | Windows x64 | Windows installer of releases |

What stays on GitHub's runners, and why:

- **Compiling and testing the engine on Windows**, which includes the Windows package of a pull request. Smart App Control stops the programs that Rust compiles and runs while it builds, and it cannot make exceptions. A release is packaged on our own Windows with the engine that was compiled before, and GitHub's Windows launches the result.
- **Engines inside the Linux desktops.** They use the C library of the system they are built on, so they are built on Ubuntu 22.04 to run on every newer distribution. The Linux package of a pull request is only for checking and needs the distribution of the runner or a newer one.
- **Linux ARM64 packages and Intel Macs**, for which there is no machine, trying the engines on clean systems, and publishing.

## Who gets to use them

A workflow can do anything to the machine it runs on. Only branches of this repository use our own runners: `desktop-ci.yml` compares the repository of a pull request, and previews of pull requests are only released for branches of this repository. Pull requests of forks run on GitHub's. A fork can still change a workflow to name our labels, so keep workflow approval required for all outside contributors, and read changes to workflows before approving a run.

## Setting up a machine

Node, pnpm and Rust are installed by the workflows in the pinned versions, in the folder of the runner or its user. Rust and everything compiled stays in `elevenex-engine` in the runner's tool cache (`RUNNER_TOOL_CACHE`), so later runs only compile what changed. It starts over when that takes more than 20 GB, or 5 GB on a Mac, or when less than 6 GB are free. Give every runner a tool cache of its own, which is the default.

- **WSL:** keep the runner on the Linux filesystem. Install Git, curl, xz, make, g++, Python 3, xvfb, xauth, fakeroot, OpenSSH and the GTK, ALSA, GBM and NSS libraries for Electron. Enable user namespaces for the account of the runner. Clang is downloaded when it is missing.
- **Windows:** install Git for Windows with Bash, Windows PowerShell, and the Visual Studio C++ Build Tools with a Windows SDK. Installers use a short temporary path for dependencies, and their uninstaller is extracted without starting it.
- **Mac:** install the Xcode command-line tools, start the runner from a logged-in session, and use a path without spaces. Jobs remove what they generated in the checkout and report the free disk space. Keep about 15 GB free. A Mac shared between repositories needs a runner for each.

To verify a machine, dispatch **Desktop CI** on a branch with **Build and try the engines for servers as well as desktop installers** and look at the runner names in the logs.
