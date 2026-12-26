#!/bin/sh
# Opt-in Linux benchmark after pnpm desktop:build, as root on a disposable runner.
# Needs iproute2, ethtool, OpenSSH and kernel support for namespaces + netem.
# SSH uses a single stdio forward to the fixture, with no login shell or user keys.
set -eu
exec unshare --mount --pid --fork --mount-proc --net -- sh -eu -c '
  mount -t tmpfs -o mode=755 tmpfs /run
  mkdir /run/sshd
  mkdir -m 700 /run/connect-test
  cd /run/connect-test
  ip link set lo mtu 1500 up
  ethtool -K lo tso off gso off gro off >/dev/null
  tc qdisc add dev lo root handle 1: prio
  for port in 22001 22002; do
    for direction in sport dport; do
      tc filter add dev lo protocol ip parent 1: prio 1 u32 match ip "$direction" "$port" 0xffff flowid 1:3
    done
  done
  ssh-keygen -q -t ed25519 -N "" -f host
  ssh-keygen -q -t ed25519 -N "" -f client
  printf "[127.0.0.1]:22001 " >known_hosts
  cat host.pub >>known_hosts
  cat >sshd_config <<EOF
ListenAddress 127.0.0.1:22001
HostKey /run/connect-test/host
AuthorizedKeysFile /run/connect-test/client.pub
PidFile /run/connect-test/sshd.pid
AuthenticationMethods publickey
PermitRootLogin prohibit-password
UsePAM yes
AllowUsers root
AllowTcpForwarding local
AllowStreamLocalForwarding no
PermitOpen 127.0.0.1:23001
MaxSessions 0
EOF
  /usr/sbin/sshd -e -f /run/connect-test/sshd_config
  exec node "$1"
' sh "$(realpath "$(dirname "$0")/connect-network.cjs")"
