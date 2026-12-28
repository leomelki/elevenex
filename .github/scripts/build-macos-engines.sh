#!/usr/bin/env bash
# Two architectures on one Apple Silicon machine. Separate target directories
# avoid Cargo's build lock and preserve the existing per-architecture caches.
set -euo pipefail

if [[ "$RUNNER_ENVIRONMENT" == self-hosted ]]; then
  targets="$RUNNER_TOOL_CACHE/elevenex-engine/target"
else
  targets="$GITHUB_WORKSPACE/apps/engine/target"
fi

# Bound the two compilers together on the 8 GB Mac. The helper tests use
# only Node and the Apple SDK, before the signing keychain is prepared.
export CARGO_BUILD_JOBS=3
CARGO_TARGET_DIR="$targets/release-macos-arm64" node scripts/server-engine.mjs macos-arm64 --release engines &
arm=$!
CARGO_TARGET_DIR="$targets/release-macos-x64" node scripts/server-engine.mjs macos-x64 --release engines &
intel=$!
trap 'kill "$arm" "$intel" 2>/dev/null || true' INT TERM

# Always join both builds, even if a test or the first compiler failed.
status=0
node --test --test-concurrency=1 scripts/task-app-macos-signing.test.cjs scripts/task-app-macos-update.test.cjs scripts/test-task-app-macos.cjs || status=$?
wait "$arm" || status=$?
wait "$intel" || status=$?
exit "$status"
