#!/usr/bin/env bash
# Install only in this runner's private tool cache. No sdkmanager, license
# prompts, SDK updates, shared debug keys or Gradle credentials.
set -euo pipefail

[[ $(uname -sm) == 'Linux x86_64' ]]
case "$RUNNER_ENVIRONMENT" in
  self-hosted) home="$RUNNER_TOOL_CACHE/elevenex-pr-android" ;;
  github-hosted) home="$RUNNER_TEMP/elevenex-pr-android" ;;
  *) exit 1 ;;
esac
mkdir -p "$home"
temp=$(mktemp -d "$home/.install-XXXXXXXX")
trap 'rm -rf "$temp"' EXIT

fetch() {
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 --max-time 600 "$1" -o "$2"
}

jdk="$home/temurin-21.0.13.1-2"
if [[ ! -x "$jdk/bin/java" ]]; then
  url=https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz
  fetch "$url" "$temp/jdk.tar.gz"
  fetch "$url.sha256.txt" "$temp/jdk.sha256"
  printf '%s  %s\n' "$(awk 'NR==1 {print $1}' "$temp/jdk.sha256")" "$temp/jdk.tar.gz" | sha256sum -c -
  mkdir "$temp/jdk"
  tar -xzf "$temp/jdk.tar.gz" --strip-components=1 -C "$temp/jdk"
  mv -T "$temp/jdk" "$jdk"
fi

# Exact archives and checksums from Google's repository2-4.xml. Each has
# a single top-level directory. Publish it only after complete extraction.
sdk="$home/sdk-37.0-r02-36.0.0"
install_archive() {
  local name=$1 sum=$2 dest=$3 required=$4
  if [[ -s "$dest/$required" && -f "$dest/.archive-$sum" ]]; then return; fi
  fetch "https://dl.google.com/android/repository/$name.zip" "$temp/$name.zip"
  printf '%s  %s\n' "$sum" "$temp/$name.zip" | sha1sum -c -
  unzip -q "$temp/$name.zip" -d "$temp/$name"
  local roots=("$temp/$name"/*)
  [[ ${#roots[@]} == 1 && -s "${roots[0]}/$required" ]]
  touch "${roots[0]}/.archive-$sum"
  mkdir -p "$(dirname "$dest")"
  if [[ -e "$dest" ]]; then mv -T "$dest" "$temp/$name.old"; fi
  mv -T "${roots[0]}" "$dest"
}

install_archive platform-37.0_r02 ed8ebf7f8822a4de5686d427f237d2fa30ff7410 "$sdk/platforms/android-37.0" android.jar
# AGP's legacy source.properties reader cannot parse a decimal API level.
# Supply the platform details from the same repository2-4.xml entry.
cat > "$temp/package.xml" <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<repo:repository xmlns:repo="http://schemas.android.com/repository/android/common/02"
    xmlns:sdk="http://schemas.android.com/sdk/android/repo/repository2/04"
    xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <localPackage path="platforms;android-37.0" obsolete="false">
    <type-details xsi:type="sdk:platformDetailsType">
      <api-level>37.0</api-level>
      <codename></codename>
      <extension-level>22</extension-level>
      <base-extension>true</base-extension>
      <layoutlib api="15"/>
    </type-details>
    <revision><major>2</major></revision>
    <display-name>Android SDK Platform 37.0</display-name>
  </localPackage>
</repo:repository>
XML
mv "$temp/package.xml" "$sdk/platforms/android-37.0/package.xml"
install_archive build-tools_r36_linux b0b6376977657e8ad9b969bacf4093601da2c6fb "$sdk/build-tools/36.0.0" zipalign
if [[ "$1" == apk ]]; then
  ndk="$home/android-ndk-r30"
  install_archive android-ndk-r30-linux 5107f898313790e449e87eee2183d9a20602dee9 "$ndk" toolchains/llvm/prebuilt/linux-x86_64/bin/clang
  echo "ANDROID_NDK_HOME=$ndk" >> "$GITHUB_ENV"
fi
{
  echo "ANDROID_HOME=$sdk"
  echo "ANDROID_SDK_ROOT=$sdk"
  echo "ANDROID_USER_HOME=$RUNNER_TEMP/android-user"
  echo "GRADLE_USER_HOME=$home/gradle"
  echo "JAVA_HOME=$jdk"
} >> "$GITHUB_ENV"
echo "$jdk/bin" >> "$GITHUB_PATH"
