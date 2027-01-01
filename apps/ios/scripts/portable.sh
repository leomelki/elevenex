#!/bin/sh
# No network, Apple SDK, mobile archive or account needed.
set -eu
cd "$(dirname "$0")/.."
sh -n scripts/ios.sh
mkdir -p artifacts
clang -std=c17 -Wall -Wextra -Werror -pedantic -DFIXTURE_CHECK \
    Tests/Fixture/MobileFixture.c -o artifacts/fixture-check
artifacts/fixture-check
for triple in arm64-apple-ios18.4 arm64-apple-ios18.4-simulator x86_64-apple-ios18.4-simulator; do
    echo '@import CMobile;' | clang -target "$triple" -x objective-c -ffreestanding \
        -fmodules -fmodules-cache-path=artifacts/clang -IElevenex/CMobile -Werror -fsyntax-only -
done
echo 'C module imports, fixture transcript and iOS launcher syntax passed.'
if ! command -v swiftc >/dev/null || ! command -v swift >/dev/null; then
    echo 'Swift 6.1+ is required for parsing and portable XCTest.' >&2
    exit 1
fi
swiftc -frontend -parse -swift-version 5 -target arm64-apple-ios18.4 \
    Elevenex/*.swift Elevenex/*/*.swift Tests/*/*.swift
swift test --scratch-path artifacts/core-tests
