# Local native phone builds

For sign-in and first use, see [Elevenex Connect on your phone](phone-start.md).
These commands build local files only. Run from the repository root after
[desktop setup](../apps/desktop/README.md#run) with the locked Electron binary
available for icon generation.

| Command | Host | Local outputs |
| --- | --- | --- |
| `pnpm phone:android` | Windows x64, Linux x64 or macOS (Intel or Apple silicon) | Unsigned release APK and Android App Bundle, each containing both ABIs |
| `pnpm phone:ios` | macOS with Xcode | Unsigned Debug simulator app and release archives of the Rust library for the simulator and arm64 devices |

Both commands run `pnpm phone:build` before compiling Rust. The engine embeds the resulting Angular assets and icons. Each target uses `cargo build --locked --offline --release -p mobile --target <triple> --target-dir <directory>` from `apps/engine`. Rerun the same pnpm command after source changes.

Use the repository's pnpm 8.15.4 workspace, a Node version supported by the desktop and renderer, and the existing Rust toolchain with Cargo, its host linker and cached locked dependencies. Put the tools on PATH in the current shell. On Windows with Rust gnullvm this includes the llvm-mingw `bin` directory. The standard libraries for the targets below must match the compiler. A missing target or cache entry stops the build. The scripts do not install tools, change the parent shell, start devices, provision accounts, sign releases or publish artifacts.

## Android

Point these variables at existing, licensed installations. Quote paths containing spaces in your shell.

| Variable | Required contents |
| --- | --- |
| `JAVA_HOME` | JDK 21, including `java` and `jar` |
| `ANDROID_HOME` | Android Platform 37.0 and Build Tools 36.0.0 |
| `ANDROID_NDK_HOME` | NDK r30 with the host LLVM tools |
| `GRADLE_USER_HOME` | Existing Gradle home with the extracted 9.9.4 wrapper distribution, completion marker, Android Gradle Plugin 9.5.3 and dependencies. Defaults to `~/.gradle`. |

Use `--no-metrics` from the first invocation of the Android CLI if using it separately. The build calls the wrapper JAR directly with `--offline --no-daemon --no-scan` and SDK downloads disabled. It checks the wrapper cache before launch because Gradle processes `--offline` after wrapper startup. The Android tools use `ANDROID_USER_HOME` or `apps/android/.android`.

Rust targets are `aarch64-linux-android` (arm64-v8a) and `x86_64-linux-android` (emulator). The script supplies API 30 NDK tools and 16 KB linker alignment in each Cargo child. The default Cargo output is `apps/android/artifacts/rust`. An explicit `CARGO_TARGET_DIR` is resolved from the repository root and passed to Gradle as `mobileTargetDir`.

The wrapper runs `:app:bundleRelease` and `:app:assembleRelease`. Look under `apps/android/app/build/outputs/` for

- `bundle/release/app-release.aab`
- `apk/release/app-release-unsigned.apk`

The command runs `zipalign -c -P 16 4` on the APK and inspects all four libraries in each archive with NDK `llvm-readelf`. It checks architecture, ELF LOAD alignment, the five Rust exports, the JNI entry points and the JNI dependency on `libelevenex_mobile.so` by basename.

Neither release output is directly installable. For a test phone or emulator,
[assemble and install a debug APK](../apps/android/README.md#install-a-debug-build)
using the Rust libraries from this build.

### Pull request APKs

When production inputs change, [PR checks](ci.md) uploads
`elevenex-android-debug-<attempt>` for seven days. Extract `app-debug.apk` and
use the [debug installation instructions](../apps/android/README.md#install-a-debug-build)
with that file. It contains both ABIs and a per-job debug signature. A different
run may have a different signer. Use a disposable device or emulator and keep
existing app data intact. CI verifies the signature, alignment, native entry
points and embedded phone entry. It does not install or launch the app.

To reproduce the checks with the offline tools above, set `GRADLE_USER_HOME`,
`ANDROID_USER_HOME` and an absolute `CARGO_TARGET_DIR` in your shell. Run from
the repository root. The first command needs no NDK, Rust targets or web build.
The APK command includes the checks and consumes the freshly built phone entry.

```sh
node .github/scripts/android.mjs check --offline
pnpm phone:build
node .github/scripts/android.mjs apk --offline
```

The APK is at `apps/android/app/build/outputs/apk/debug/app-debug.apk`. CI
reduces Rust optimization and link time for this test build and can fetch the
locked dependencies on a cold runner. The local `pnpm phone:android` command
still builds the unsigned release outputs offline.

## iOS

Use a native Mac shell, a configured Xcode 16.3 or later and both iOS SDKs at 18.4 or later. The build sets the deployment target to 18.4. It uses `uname -m` just like the existing simulator script. Apple silicon needs `aarch64-apple-ios-sim`, Intel needs `x86_64-apple-ios`, and both need `aarch64-apple-ios` for the device library.

Xcode and `apps/ios/scripts/ios.sh` require `apps/engine/target/<triple>/release/libelevenex_mobile.a`, so iOS uses that directory even when `CARGO_TARGET_DIR` is set. Both archives must define all five C exports. The script's `build` action produces `apps/ios/artifacts/DerivedData/Build/Products/Debug-iphonesimulator/Elevenex.app`.

Follow the [iOS guide](../apps/ios/README.md#build-the-native-app) to run the
simulator app or prepare a separate signed device build. For hosted tests
only, use `pnpm phone:ios --test <UDID>` with the UUID of an already booted,
disposable offline iOS simulator. Keep it running throughout the test.

## Local regression checks

Run `node --test scripts/phone-native.test.mjs` without SDKs or devices. These tests use temporary directories and simulated tool output to check invocation order, paths, flags, package validation and failure handling. A real platform build is still needed to verify the installed tools and binaries.
