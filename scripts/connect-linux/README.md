# Elevenex Connect on Linux

Connect gives approved computers access to this Linux user's Elevenex engine, including terminals and files. Use a personal, unprivileged Linux account. Anyone running programs as that user, or as root, can access the server identity. Use separate Unix accounts on a shared host.

## Prerequisites

- SSH is optional. If you also use SSH, choose the same Linux account and home to share the workspace. The [SSH engine requirements](../../apps/desktop/README.md) apply, including x64 or ARM64, glibc and Git. The installer uses a POSIX shell, GNU coreutils, gzip, util-linux `flock` and a running systemd user manager. Check `systemctl --user status` from the login session. To keep the service running after logout or across reboots, arrange user lingering with the host administrator.
- Use a real absolute home path without symlinks. Its ancestors must belong to the user or root and deny group and other writes. The installer refuses root and unsafe permissions. Connect needs outbound HTTPS and WebSockets to `connect.elevenex.app`. No incoming network port or SSH agent forwarding is required.
- The server uses the Node binary inside the matching installed SSH engine. A fresh terminal install also needs Node 22 or newer on PATH to fetch the published engine over HTTPS, check its SHA-256 and validate its archive with the SSH installer. A missing or mismatched release stops installation.

## From the desktop

1. Sign in to Connect on a trusted desktop. Connect to the Linux host over SSH in Elevenex to install the matching engine. The enrollment connection uses the saved SSH settings and requires noninteractive authentication.
2. Start Connect enrollment on that server. The desktop uploads the service over SSH. Follow the browser link to sign in again using **the same account**. Check the sign-in code in the browser against the desktop.
3. Compare the new device's approval code with the server code shown by the desktop and approve only if they match. The SSH session returns the matching code to the server. An unexpected first-device registration, another account, or an already enrolled server cannot complete this flow.

This flow grants lasting server access. The desktop itself stays private unless you separately choose **Add this computer**. Only a new server identity is enrolled. The desktop never sends its own token or signing key. Keep SSH available for recovery and engine updates.

## From a terminal

Obtain the installer for the desktop's exact release. Transfer the verified file to the server over SSH, or download from a trusted HTTPS release and verify against a digest received through a trusted channel. For example, with `file` set to the filename and `digest` to the expected SHA-256 on the server, run the following in a private directory.

```sh
printf '%s  %s\n' "$digest" "$file" | sha256sum -c - &&
  sh "$file" github
```

Choose `google` or `github`. Confirm the shell-access prompt only if approved devices should be able to run commands as this Linux user. The installer asks on upgrades too. Run interactively, for example `ssh -t my-server 'sh ~/elevenex-connect.sh google'` if you saved the verified installer under that name. Keep the terminal and link private. Open the displayed URL in a browser on any trusted computer, check the sign-in code, and finish OAuth there. No password is entered into Elevenex.

The first device creates the account. Otherwise, compare the **second code** with the approval request on an already approved device. Approve on that device and type the matching code into the server terminal, including the hyphens. Cancel with Ctrl+C on any mismatch. Enrollment times out after ten minutes. The systemd user service starts only after successful enrollment.

If the server was the first device, sign in on the new desktop and use the following on the server to approve it. This temporarily disconnects Connect sessions. Compare the codes on both machines and confirm on both. Run the final start command even if you cancelled approval.

```sh
systemctl --user stop elevenex-connect.service
sh ~/.elevenex/desktop-remote/connect/elevenex-connect approve
systemctl --user start elevenex-connect.service
```

## Operation and recovery

- Inspect `systemctl --user status elevenex-connect.service`. The unit runs one account watcher. Each authenticated stream launches one SSH-compatible `runtime.js bridge` against `~/.elevenex/desktop-remote`. Both transports use the same database, daemon and workspace. Stopping Connect closes its bridges while allowing a detached engine to continue serving SSH. A running service does not guarantee relay connectivity or engine readiness.
- Connect joins the pinned revision and never forces a handoff. If a different engine is active, use an explicit desktop SSH connection to coordinate the update. Stop the service and run the matching terminal installer to update the service, reusing the existing identity. Old versioned files remain in place. Desktop development workspaces use `desktop-remote-dev/<namespace>` and `elevenex-connect-<namespace>.service`. The public terminal installer targets the release workspace only.
- An interrupted install may leave an approved identity even if service activation failed. Inspect the account and service before retrying. The unencrypted server key and token live in `connect/identity`, an owner-only file (0600) in an owner-only directory (0700). The store rejects unexpected owners, links and readable credentials. Protect backups accordingly. Revoke a potentially exposed device from another trusted computer.
- To disconnect permanently, run the commands below. If network access failed during sign-out, remove the device from another trusted computer as well. This leaves SSH runtime data intact.

```sh
systemctl --user disable --now elevenex-connect.service
sh ~/.elevenex/desktop-remote/connect/elevenex-connect sign-out
```

## Build and distribution

From the repository root, build the desktop for a published engine revision and generate the installer.

```sh
pnpm desktop:build
node scripts/connect-linux/package.mjs
```

The script reads `apps/desktop/dist/backend-release.json` and produces `artifacts/connect-linux/elevenex-connect-<release-tag>.sh` and its `.sha256` file. Publish the exact bytes as immutable HTTPS assets and supply the digest through trusted release metadata. The packaging command performs no upload. A checksum served beside an installer alone does not authenticate a compromised release source.

[Service sources](../../apps/desktop/src/connect/linux) package the compiled Connect account, its runtime dependencies, `ws` with its license and the same client modules used by SSH. The desktop path gzips the script and checks the transmitted bytes before execution. Its newline-delimited SSH events are `open` (URL and id), `confirm` (approval code and id), and `ready` (id after service start). The only reply is the exact comparison code followed by LF. Treat this stream as private and never record it.

Run `node --test apps/desktop/test/connect-linux.test.cjs` after compilation. The tests use simulated account responses. Verify actual OAuth and service activation separately on a disposable Linux account, including concurrent SSH and Connect access, logout, reconnect and revocation.
