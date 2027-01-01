#!/bin/sh
# Use the active Xcode installation without changing it or requesting provisioning.
set -eu

usage() {
    echo 'Usage: sh scripts/ios.sh build | test <simulator-UDID> | archive <private.xcconfig>' >&2
    exit 2
}

case "${1:-}" in
    build) [ "$#" -eq 1 ] || usage ;;
    test)
        [ "$#" -eq 2 ] || usage
        case "$2" in ''|*[!0-9a-fA-F-]*) usage ;; esac
        ;;
    archive)
        [ "$#" -eq 2 ] || usage
        case "$2" in /*) signing="$2" ;; *) signing="$PWD/$2" ;; esac
        [ -f "$signing" ] || { echo 'Signing configuration not found.' >&2; exit 2; }
        ;;
    *) usage ;;
esac

if [ "$(uname -s)" != Darwin ] || ! command -v xcodebuild >/dev/null 2>&1; then
    echo 'This action requires macOS and Xcode with the iOS 18.4 SDK or later.' >&2
    exit 1
fi

cd "$(dirname "$0")/.."
case "$1" in
    archive) target=aarch64-apple-ios ;;
    *)
        case "$(uname -m)" in
            arm64) target=aarch64-apple-ios-sim ;;
            x86_64) target=x86_64-apple-ios ;;
            *) echo 'Unsupported simulator architecture.' >&2; exit 1 ;;
        esac
        ;;
esac
library="../engine/target/$target/release/libelevenex_mobile.a"
if [ ! -s "$library" ]; then
    echo "Missing $library. Follow the phone asset and cargo build steps in apps/ios/README.md." >&2
    exit 1
fi
output="$PWD/artifacts"
mkdir -p "$output"
plutil -lint -- Elevenex.xcodeproj/project.pbxproj Elevenex/Info.plist Elevenex/PrivacyInfo.xcprivacy

run_xcode() {
    xcodebuild -project Elevenex.xcodeproj -scheme Elevenex \
        -derivedDataPath "$output/DerivedData" "$@"
}

run_simulator() {
    run_xcode -configuration Debug -sdk iphonesimulator ARCHS="$(uname -m)" \
        CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY= "$@"
}

case "$1" in
    build)
        run_simulator -destination 'generic/platform=iOS Simulator' build
        app="$output/DerivedData/Build/Products/Debug-iphonesimulator/Elevenex.app"
        test -f "$app/Elevenex"
        test -f "$app/Assets.car"
        plutil -lint -- "$app/Info.plist" "$app/PrivacyInfo.xcprivacy"
        printf 'Simulator app: %s\n' "$app"
        ;;
    test)
        run_simulator -destination "platform=iOS Simulator,id=$2" -parallel-testing-enabled NO test
        ;;
    archive)
        archive="$output/Elevenex-$(date -u +%Y%m%d-%H%M%S).xcarchive"
        run_xcode -configuration Release -destination 'generic/platform=iOS' \
            -xcconfig "$signing" -archivePath "$archive" archive
        test -f "$archive/Products/Applications/Elevenex.app/Elevenex"
        printf 'Archive: %s\n' "$archive"
        ;;
esac
