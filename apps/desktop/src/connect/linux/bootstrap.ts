import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { backendRelease, type BackendRelease } from '../../backend/release';
import { shellQuote } from '../../remote/ssh';
import { linuxSources } from './sources';

interface DesktopEnrollment {
  provider: 'google' | 'github';
  expectedAccount: string;
  developmentNamespace?: string;
}

export async function linuxInstaller(metadata: BackendRelease, ssh?: DesktopEnrollment): Promise<string> {
  const { tag, version } = backendRelease(metadata, 'linux', 'x64');
  const namespace = ssh?.developmentNamespace;
  if (namespace !== undefined && !/^[a-f0-9]{32}$/.test(namespace)) throw new Error('Invalid development workspace');
  if (ssh && ((ssh.provider !== 'google' && ssh.provider !== 'github') ||
      !new RegExp(`^${ssh.provider}:[0-9]{1,120}$`).test(ssh.expectedAccount))) throw new Error('Invalid Connect account');
  const { clientId, script, appId } = await linuxSources();
  const relative = '.elevenex/' + (namespace ? 'desktop-remote-dev/' + namespace : 'desktop-remote');
  const unit = 'elevenex-connect' + (namespace ? '-' + namespace : '') + '.service';
  const preamble = `#!/bin/sh
set -eu
umask 077
unset NODE_OPTIONS NODE_PATH ELECTRON_RUN_AS_NODE SSH_AUTH_SOCK
export WS_NO_BUFFER_UTIL=1 WS_NO_UTF_8_VALIDATE=1
fail() { printf '%s\\n' "$1" >&2; exit 1; }
uid=$(id -u)
[ "$(uname -s)" = Linux ] && [ "$uid" != 0 ] || fail 'Use an unprivileged Linux account.'
case "$(uname -m)" in x86_64|amd64) arch=x64;; arm64|aarch64) arch=arm64;; *) fail 'Use Linux x64 or arm64.';; esac
root="$HOME/${relative}"
base="$root/connect"
cache="$root/runtimes/${tag}-linux-$arch"
node="$cache/backend/node/bin/node"
app="$base/${appId}"
# Do not execute a cached Node or create secret files under a shared writable path.
trusted() {
  path="$1"
  [ "$(readlink -f "$path")" = "$path" ] || fail 'Unexpected symbolic link.'
  while [ "$path" != / ]; do
    owner=$(stat -c %u "$path")
    mode=$(stat -c %a "$path")
    { [ "$owner" = "$uid" ] || [ "$owner" = 0 ]; } && [ "$((0$mode & 022))" = 0 ] || fail 'Unsafe Connect path.'
    path=$(dirname "$path")
  done
}
trusted "$HOME"`;
  const args = `"$root" '${clientId}' '${tag}' '${version}'`;
  const launcher = `${preamble}
case "$1" in serve|approve|sign-out) ;; *) fail 'Use serve, approve or sign-out.';; esac
trusted "$node"
trusted "$app/connect/linux/cli.js"
trusted "$root/clients/${clientId}/runtime.js"
exec flock -n -F "$base" "$node" "$app/connect/linux/cli.js" "$1" ${args}`;
  const install = ssh ? `fail 'Connect with SSH in Elevenex first to install the matching Linux engine.'` :
    `command -v node >/dev/null && node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)' || fail 'Install Node 22 or newer for initial setup.'
  printf 'Installing the matching Elevenex engine...\\n'
  mkdir "$stage/engine"
  node "$stage/app/remote/server-install.js" "$stage/engine" linux "$arch" '${version}' '${tag}' '${clientId.slice(0, 32)}' >/dev/null || fail 'Unable to download and verify the engine.'
  mv -T "$stage/engine" "$cache"`;
  return `${preamble}
${ssh ? `provider=${ssh.provider}` : `case "\${1-}" in github|google) provider="$1";; *) fail 'Choose github or google.';; esac`}
for tool in systemctl flock git; do command -v "$tool" >/dev/null || fail "Install $tool first."; done
systemctl --user show-environment >/dev/null || fail 'Enable the systemd user manager first.'
for dir in "$HOME/.elevenex" ${namespace ? '"$HOME/.elevenex/desktop-remote-dev" ' : ''}"$root" "$base" "$root/clients" "$root/runtimes"; do
  [ -d "$dir" ] || mkdir "$dir"
  trusted "$dir"
done
[ "$(stat -c %u:%a "$base")" = "$uid:700" ] || fail 'Connect requires a private directory.'
exec 9<"$base"
flock -n 9 || fail 'Stop the running Connect service before re-enrolling.'
stage=$(mktemp -d "$base/.install-XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
${script}
if [ ! -d "$cache" ]; then
  ${install}
fi
trusted "$node"
trusted "$cache/backend/main.cjs"
[ -s "$cache/installation.sha256" ] && [ -x "$node" ] || fail 'Incomplete engine installation.'
[ -d "$root/clients/${clientId}" ] || mv -T "$stage/client" "$root/clients/${clientId}"
[ -d "$app" ] || mv -T "$stage/app" "$app"
trusted "$app/connect/linux/cli.js"
trusted "$root/clients/${clientId}/runtime.js"
cat > "$stage/elevenex-connect" <<'EX11_LAUNCH'
${launcher}
EX11_LAUNCH
cat > "$stage/${unit}" <<'EX11_UNIT'
[Unit]
Description=Elevenex Connect
[Service]
Type=exec
ExecStart=/bin/sh "%h/${relative}/connect/elevenex-connect" serve
UMask=0077
LimitCORE=0
Restart=on-failure
RestartSec=10
# A detached backend can also be serving SSH users. Only stop Connect itself.
KillMode=process
[Install]
WantedBy=default.target
EX11_UNIT
${ssh ? '' : `printf 'Allow remote shell access as %s from approved devices, including after logout? [y/N] ' "$(id -un)"
IFS= read -r answer
case "$answer" in y|Y|yes|YES) ;; *) fail 'Server sharing canceled.';; esac`}
EX11_ACCOUNT='${ssh?.expectedAccount ?? ''}' "$node" "$app/connect/linux/cli.js" enroll ${args} "$provider" "$stage"
mv -T "$stage/elevenex-connect" "$base/elevenex-connect"
mv -T "$stage/${unit}" "$base/${unit}"
systemctl --user enable "$base/${unit}" >/dev/null
systemctl --user daemon-reload
flock -u 9
systemctl --user start '${unit}' >/dev/null
${ssh ? 'cat "$stage/ready"' : `printf 'Elevenex Connect started. Check systemctl --user status ${unit} for details.\\n'`}
`;
}

/** The account and code never enter SSH argv. Keep stdin for interactive
 * approval after reading exactly the expected number of compressed bytes. */
export async function linuxEnrollment(release: BackendRelease, provider: 'google' | 'github', developmentNamespace: string | undefined,
  expectedAccount: string): Promise<{ command: string; payload: Buffer }> {
  const payload = await promisify(gzip)(await linuxInstaller(release, { provider, developmentNamespace, expectedAccount }));
  const digest = createHash('sha256').update(payload).digest('hex');
  const loader = [
    'set -eu', 'umask 077', 'tmp=$(mktemp -d)', `trap 'rm -rf "$tmp"' EXIT`,
    `head -c ${payload.length} > "$tmp/setup.gz"`,
    `printf '%s  %s\\n' '${digest}' "$tmp/setup.gz" | sha256sum -c - >/dev/null`,
    'gzip -dc "$tmp/setup.gz" > "$tmp/setup.sh"', 'sh "$tmp/setup.sh"',
  ].join('; ');
  return { command: 'sh -c ' + shellQuote(loader), payload };
}
