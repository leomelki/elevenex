import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkPackage } from './android-package.mjs';
import { buildAssets, buildLibrary, requireFile } from './build.mjs';

const targets = ['aarch64-linux-android', 'x86_64-linux-android'];

export function androidEnv(env, target, bin, windows) {
  const suffix = target.replaceAll('-', '_');
  const prefix = 'CARGO_TARGET_' + suffix.toUpperCase();
  const flags = prefix + '_RUSTFLAGS';
  const extra = [`-Clink-arg=--target=${target}30`, '-Clink-arg=-Wl,-z,max-page-size=16384'];
  const child = {
    ...env,
    [prefix + '_LINKER']: join(bin, windows ? 'clang.exe' : 'clang'),
    [flags]: [env[flags], ...extra].filter(Boolean).join(' '),
    ['CC_' + suffix]: join(bin, target + (windows ? '30-clang.cmd' : '30-clang')),
    ['AR_' + suffix]: join(bin, windows ? 'llvm-ar.exe' : 'llvm-ar'),
  };
  // Global rustflags take precedence over target variables in Cargo.
  if (env.CARGO_ENCODED_RUSTFLAGS !== undefined || env.RUSTFLAGS !== undefined) {
    const global = env.CARGO_ENCODED_RUSTFLAGS ?? env.RUSTFLAGS.trim().split(/ +/).join('\x1f');
    child.CARGO_ENCODED_RUSTFLAGS = [global, child[flags].split(' ').join('\x1f')].filter(Boolean).join('\x1f');
  }
  return child;
}

export async function checkWrapper(cwd, home) {
  const wrapper = join(cwd, 'gradle/wrapper/gradle-wrapper.jar');
  await requireFile(wrapper, 'Gradle wrapper');
  // --offline only applies after the wrapper starts Gradle. Check its URL-keyed cache first.
  const properties = await readFile(join(cwd, 'gradle/wrapper/gradle-wrapper.properties'), 'utf8');
  const url = properties.match(/^distributionUrl=(.+)$/m)?.[1].trim().replace('\\:', ':');
  if (!url?.endsWith('-bin.zip')) throw new Error('Unsupported Gradle wrapper distribution');
  const file = new URL(url).pathname.split('/').pop();
  const key = BigInt('0x' + createHash('md5').update(url).digest('hex')).toString(36);
  const cache = join(home, 'wrapper/dists', file.slice(0, -4), key);
  const distribution = file.replace('-bin.zip', '');
  await requireFile(join(cache, distribution, 'lib', distribution.replace('gradle-', 'gradle-launcher-') + '.jar'),
    'offline Gradle distribution');
  const marker = await stat(join(cache, file + '.ok')).catch(() => undefined);
  if (!marker?.isFile()) {
    throw new Error(`Incomplete offline Gradle distribution in ${cache}`);
  }
  return wrapper;
}

export async function androidTools({ root, env, run, platform, arch }, cwd, { offline = true } = {}) {
  const host = { win32: 'windows', linux: 'linux', darwin: 'darwin' }[platform];
  if (!host || !(arch === 'x64' || (host === 'darwin' && arch === 'arm64'))) {
    throw new Error(`Unsupported NDK host ${platform} ${arch}`);
  }
  const windows = host === 'windows';
  for (const name of ['JAVA_HOME', 'ANDROID_HOME', 'ANDROID_NDK_HOME']) {
    if (!env[name]) throw new Error(`Set ${name} (see docs/phone-build.md)`);
  }
  const java = await requireFile(join(env.JAVA_HOME, windows ? 'bin/java.exe' : 'bin/java'), 'JDK 21');
  const jar = await requireFile(join(env.JAVA_HOME, windows ? 'bin/jar.exe' : 'bin/jar'), 'JDK 21 jar');
  const version = await run(java, ['--version'], { cwd, env, capture: true });
  if (!/^(?:java|openjdk) 21\b/.test(version)) throw new Error('JAVA_HOME must point to JDK 21');
  await requireFile(join(env.ANDROID_HOME, 'platforms/android-37.0/android.jar'), 'Android Platform 37.0');
  const zipalign = await requireFile(join(env.ANDROID_HOME, 'build-tools/36.0.0', windows ? 'zipalign.exe' : 'zipalign'), 'Android Build Tools 36.0.0');
  const ndk = await requireFile(join(env.ANDROID_NDK_HOME, 'source.properties'), 'NDK r30');
  if (!/^Pkg\.Revision\s*=\s*30\./m.test(await readFile(ndk, 'utf8'))) throw new Error('ANDROID_NDK_HOME must point to NDK r30');
  const bin = join(env.ANDROID_NDK_HOME, 'toolchains/llvm/prebuilt', host + '-x86_64', 'bin');
  const readelf = await requireFile(join(bin, windows ? 'llvm-readelf.exe' : 'llvm-readelf'), 'NDK llvm-readelf');
  for (const tool of ['clang', 'llvm-ar']) {
    await requireFile(join(bin, windows ? tool + '.exe' : tool), 'NDK ' + tool);
  }
  for (const target of targets) {
    await requireFile(join(bin, target + (windows ? '30-clang.cmd' : '30-clang')), 'NDK API 30 compiler');
  }
  const home = resolve(root, env.GRADLE_USER_HOME || join(homedir(), '.gradle'));
  const wrapper = offline ? await checkWrapper(cwd, home)
    : await requireFile(join(cwd, 'gradle/wrapper/gradle-wrapper.jar'), 'Gradle wrapper');
  return { windows, bin, readelf, java, jar, home, wrapper, zipalign };
}

export async function buildAndroidLibraries(context, { bin, windows }, directory) {
  for (const target of targets) {
    const child = androidEnv(context.env, target, bin, windows);
    await buildLibrary({ ...context, env: child }, target, directory, 'so');
  }
}

export async function android(context, args) {
  if (args.length) throw new Error('Usage: pnpm phone:android');
  const { root, env, run } = context;
  const cwd = join(root, 'apps/android');
  const directory = resolve(root, env.CARGO_TARGET_DIR || 'apps/android/artifacts/rust');
  const tools = await androidTools(context, cwd);
  const { java, home, wrapper, zipalign } = tools;
  await buildAssets(context);
  await buildAndroidLibraries(context, tools, directory);
  // Invoke the same wrapper JAR as gradlew.bat without passing paths through cmd.exe.
  const gradleEnv = { ...env, GRADLE_USER_HOME: home, ANDROID_USER_HOME: env.ANDROID_USER_HOME || join(cwd, '.android') };
  await run(java, [
    '-jar', wrapper, '--offline', '--no-daemon', '--no-scan', '-Pandroid.builder.sdkDownload=false',
    '-PphoneAbis=arm64-v8a,x86_64', `-PmobileTargetDir=${directory}`, ':app:bundleRelease', ':app:assembleRelease',
  ], { cwd, env: gradleEnv });
  const outputs = join(cwd, 'app/build/outputs');
  const bundle = await requireFile(join(outputs, 'bundle/release/app-release.aab'), 'unsigned bundle');
  const apk = await requireFile(join(outputs, 'apk/release/app-release-unsigned.apk'), 'unsigned APK');
  await run(zipalign, ['-c', '-P', '16', '4', apk], { cwd, env });
  await checkPackage(context, tools, bundle, 'base/');
  await checkPackage(context, tools, apk, '');
  console.log(`Unsigned Android outputs\n${bundle}\n${apk}`);
}
