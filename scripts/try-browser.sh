#!/bin/sh
# Whether agents get a browser with nothing but an engine:
#
#   try-browser.sh <engine.gz> <browser-host.tar.gz> [image …]
#
# On this machine, and as root in a container of each image. Nothing is installed in
# them, because no server has to have anything. The archive is that of the same build:
# it is not published yet. Everything else is downloaded like on any server.
set -eu
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
gzip -dc "$1" > "$folder/elevenex-engine"
mkdir "$folder/browser-host"
tar -xzf "$2" -C "$folder/browser-host"
cut -c1-64 "$2.sha256" | tr -d '\n' > "$folder/browser-host/digest"
chmod -R a+rX "$folder"
chmod 755 "$folder/elevenex-engine"
shift 2
"$folder/elevenex-engine" try-browser
for image in "$@"; do
  echo "== $image"
  docker run --rm -v "$folder:/engine:ro" "$image" /engine/elevenex-engine try-browser
done
