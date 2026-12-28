#!/usr/bin/env bash
# Rust for the engine. On runners of our own it lives in the runner's tool folder,
# together with everything compiled so far: nothing is installed for the user, and
# only what changed is compiled again. Macs still have Bash 3.2.
set -euo pipefail

rust=1.101.0
rustup=1.29.4
llvm=20261215
llvm_sum=7f4e94c4c3a22644d55d161c15c3c0cb4aae2373a83af87e460bb8c0af7058be

fetch() { # <url> <sha256> <file>
  curl --fail --silent --show-error --location --retry 3 --max-time 600 "$1" --output "$3"
  local found; found=$( (sha256sum "$3" 2>/dev/null || shasum -a 256 "$3") | cut -d' ' -f1)
  [[ "$found" == "$2" ]] || { echo "::error::$1 has the wrong checksum"; exit 1; }
}
keep() { echo "$1=$2" >> "$GITHUB_ENV"; export "$1=$2"; }

keep CARGO_INCREMENTAL 0
if [[ "$RUNNER_ENVIRONMENT" == self-hosted ]]; then
  if [[ "$RUNNER_OS" == Windows ]]; then
    echo '::error::Smart App Control stops programs that Rust compiles and runs while it builds. Use a hosted runner for this job.'
    exit 1
  fi
  home="$RUNNER_TOOL_CACHE/elevenex-engine"
  mkdir -p "$home"
  # Settings and versions that nobody uses any more are never cleaned up by Cargo.
  limit=20; [[ "$RUNNER_OS" != macOS ]] || limit=8
  used=$(du -sk "$home/target" 2>/dev/null | awk '{print int($1/1048576)}' || true)
  free=$(df -Pk "$home" | awk 'NR==2 {print int($4/1048576)}')
  echo "Compiled files use ${used:-0} GB and $free GB are free."
  if (( ${used:-0} > limit || free < 6 )); then
    echo 'Starting over.'
    rm -rf "$home/target"
  fi
  keep CARGO_HOME "$home/cargo"
  keep RUSTUP_HOME "$home/rustup"
  keep CARGO_TARGET_DIR "$home/target/$CACHE"
  echo "$home/cargo/bin" >> "$GITHUB_PATH"
  export PATH="$home/cargo/bin:$PATH"
  if [[ ! -x "$home/cargo/bin/rustup" ]]; then
    case "$(uname -sm)" in
      'Linux x86_64') host=x86_64-unknown-linux-gnu sum=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13 ;;
      'Darwin arm64') host=aarch64-apple-darwin sum=217d1f3386b158fa54c14e234bf59b060abfb955d511e2603e94ace0467796f8 ;;
      *) echo "::error::No Rust is prepared for $(uname -sm)"; exit 1 ;;
    esac
    fetch "https://static.rust-lang.org/rustup/archive/$rustup/$host/rustup-init" "$sum" "$RUNNER_TEMP/rustup-init"
    chmod +x "$RUNNER_TEMP/rustup-init"
    "$RUNNER_TEMP/rustup-init" -y --no-modify-path --profile minimal --default-toolchain none
  fi
fi

keep RUSTUP_TOOLCHAIN "$rust"
rustup toolchain install "$rust" --profile minimal --no-self-update ${TARGET:+--target "$TARGET"}
if [[ "$RUNNER_ENVIRONMENT" == self-hosted ]]; then
  rustup toolchain list | awk -v keep="$rust-" 'index($1, keep) != 1 {print $1}' | while read -r old; do
    rustup toolchain uninstall "$old"
  done
fi

# Any clang can compile for musl. This one also has what programs for Windows need,
# and it is a download that nobody has to install.
if [[ "$COMPILER" == windows ]] || { [[ "$COMPILER" == musl ]] && ! command -v clang > /dev/null; }; then
  tools="${home:-$RUNNER_TEMP}/llvm-$llvm"
  if [[ ! -x "$tools/bin/clang" ]]; then
    name="llvm-mingw-$llvm-ucrt-ubuntu-22.04-x86_64"
    fetch "https://github.com/mstorsjo/llvm-mingw/releases/download/$llvm/$name.tar.xz" "$llvm_sum" "$RUNNER_TEMP/llvm.tar.xz"
    rm -rf "$tools" "$tools.new"; mkdir -p "$tools.new"
    tar -xJf "$RUNNER_TEMP/llvm.tar.xz" -C "$tools.new" --strip-components=1
    mv "$tools.new" "$tools"; rm "$RUNNER_TEMP/llvm.tar.xz"
  fi
  keep ELEVENEX_LLVM_MINGW "$tools"
  # Only these two: the folder also has compilers for Windows under common names.
  mkdir -p "$tools/path"
  ln -sf "$tools/bin/clang" "$tools/bin/llvm-ar" "$tools/path/"
  echo "$tools/path" >> "$GITHUB_PATH"
fi
