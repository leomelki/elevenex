#!/bin/sh
# Whether an engine for servers works on this machine: `try-server-engine.sh <file.gz>`.
# It gets a home of its own and leaves nothing behind.
set -eu
packed=$1
HOME=$(mktemp -d)
export HOME
trap 'rm -rf "$HOME"' EXIT
engine="$HOME/.elevenex/server/engines/1-1790000000-0123456789abcdef/elevenex-engine"
mkdir -p "$(dirname "$engine")"
gzip -dc "$packed" > "$engine"
chmod 700 "$engine"
"$engine" version
# The bridge starts an engine, says that it is ready and leaves with its input.
said=$( (sleep 3) | "$engine" bridge | tr -c '[:print:]' ' ')
case "$said" in *'"news":"ready"'*) ;; *) echo "The bridge said: $said" >&2; exit 1;; esac
[ -S "$HOME/.elevenex/server/run/engine.sock" ]
"$engine" uninstall --with-data
[ ! -e "$HOME/.elevenex/server" ]
echo 'It works here.'
