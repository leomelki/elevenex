import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { android, androidEnv } from './phone-native/android.mjs';
import { checkElf } from './phone-native/android-package.mjs';
import { run, verifySymbols } from './phone-native/build.mjs';
import { ios } from './phone-native/ios.mjs';

const names = ['create', 'send', 'next', 'free', 'close'].map(name => 'ex_mobile_' + name);
const udid = '65B35820-6DD1-4D4D-A3CC-529A81AC1784';

function elf(path) {
  const machine = path.includes('arm64-v8a') ? 'AArch64' : 'Advanced Micro Devices X86-64';
  const exports = path.endsWith('_jni.so')
    ? ['create', 'send', 'next', 'close'].map(method => 'Java_app_elevenex_phone_NativeMobile_' + method)
    : names;
  return [
    'Machine: ' + machine, 'LOAD 0 0 0 0 0 R 0x4000', 'LOAD 0 0 0 0 0 R E 0x4000',
    '(NEEDED) Shared library: [libelevenex_mobile.so]',
    ...exports.map(name => '1: 0 1 FUNC GLOBAL DEFAULT 11 ' + name),
  ].join('\n');
}

async function file(path, data = 'fixture') {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

async function fixture(t, platform, { arch = 'arm64', state = 'Booted' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'phone checkout '));
  t.after(() => rm(root, { force: true, recursive: true }));
  const env = { npm_execpath: join(root, 'pnpm bin/pnpm.cjs'), CARGO_TARGET_DIR: join(root, 'cargo output') };
  const calls = [];
  async function record(command, args, { cwd, env }) {
    calls.push({ command, args, cwd, env });
    if (command === 'uname') return arch;
    if (args[0] === '--sdk') return '18.4';
    if (args[0] === '--version') return 'openjdk 21.0.13';
    if (args[0] === 'simctl') return JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-4': [{ udid, state }] } });
    if (args[0] === 'nm') return names.map(name => '_' + name).join('\n');
    if (args[0] === '-hlWd') return elf(args.at(-1));
    if (command === 'cargo') {
      const target = args[args.indexOf('--target') + 1];
      const directory = args[args.indexOf('--target-dir') + 1];
      await file(join(directory, target, 'release', platform === 'darwin' ? 'libelevenex_mobile.a' : 'libelevenex_mobile.so'));
    }
    if (args[0] === '-jar') {
      await file(join(cwd, 'app/build/outputs/bundle/release/app-release.aab'));
      await file(join(cwd, 'app/build/outputs/apk/release/app-release-unsigned.apk'));
    }
  }
  return { root, platform, arch: 'x64', env, calls, run: record };
}

test('Windows uses the pinned offline wrapper after the assets and both release libraries', async t => {
  const context = await fixture(t, 'win32');
  const { root, env, calls } = context;
  Object.assign(env, {
    JAVA_HOME: join(root, 'jdk 21'), ANDROID_HOME: join(root, 'sdk'),
    ANDROID_NDK_HOME: join(root, 'ndk r30'), GRADLE_USER_HOME: join(root, 'gradle home'),
    CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: '--sysroot=local',
  });
  const bin = join(env.ANDROID_NDK_HOME, 'toolchains/llvm/prebuilt/windows-x86_64/bin');
  await file(join(env.JAVA_HOME, 'bin/java.exe'));
  await file(join(env.JAVA_HOME, 'bin/jar.exe'));
  await file(join(env.ANDROID_HOME, 'platforms/android-37.0/android.jar'));
  await file(join(env.ANDROID_HOME, 'build-tools/36.0.0/zipalign.exe'));
  await file(join(env.ANDROID_NDK_HOME, 'source.properties'), 'Pkg.Revision = 30.0.16248370');
  for (const name of ['clang.exe', 'llvm-ar.exe', 'llvm-readelf.exe', 'aarch64-linux-android30-clang.cmd', 'x86_64-linux-android30-clang.cmd']) {
    await file(join(bin, name));
  }
  const wrapper = join(root, 'apps/android/gradle/wrapper');
  await file(join(wrapper, 'gradle-wrapper.jar'));
  await file(join(wrapper, 'gradle-wrapper.properties'), 'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.4-bin.zip\r\n');
  await assert.rejects(android(context, []), /offline Gradle distribution/);
  assert.ok(calls.every(call => call.args[0] === '--version'));
  const cache = join(env.GRADLE_USER_HOME, 'wrapper/dists/gradle-9.9.4-bin/cz5288b31tb0e8cpplasp7z5l');
  await file(join(cache, 'gradle-9.9.4/lib/gradle-launcher-9.9.4.jar'));
  await file(join(cache, 'gradle-9.9.4-bin.zip.ok'), '');
  const original = { ...env };
  await android(context, []);
  assert.deepEqual(env, original);
  const actions = calls.filter(call => call.args[0] !== '--version');
  const [assets, arm, x64, gradle, align] = actions;
  assert.deepEqual(assets.args, [env.npm_execpath, 'phone:build']);
  for (const [call, target] of [[arm, 'aarch64-linux-android'], [x64, 'x86_64-linux-android']]) {
    assert.equal(call.cwd, join(root, 'apps/engine'));
    assert.deepEqual(call.args, ['build', '--locked', '--offline', '--release', '-p', 'mobile',
      '--target', target, '--target-dir', env.CARGO_TARGET_DIR]);
    const key = target.replaceAll('-', '_');
    const prefix = 'CARGO_TARGET_' + key.toUpperCase();
    assert.equal(call.env[prefix + '_LINKER'], join(bin, 'clang.exe'));
    assert.equal(call.env['CC_' + key], join(bin, target + '30-clang.cmd'));
    assert.equal(call.env['AR_' + key], join(bin, 'llvm-ar.exe'));
    assert.ok(call.env[prefix + '_RUSTFLAGS'].includes('--target=' + target + '30'));
    assert.match(call.env[prefix + '_RUSTFLAGS'], /max-page-size=16384/);
  }
  assert.match(arm.env.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS, /^--sysroot=local /);
  assert.equal(gradle.command, join(env.JAVA_HOME, 'bin/java.exe'));
  assert.ok(gradle.args.includes('-PmobileTargetDir=' + env.CARGO_TARGET_DIR));
  assert.ok(gradle.args.includes('--offline'));
  assert.deepEqual(gradle.args.slice(-2), [':app:bundleRelease', ':app:assembleRelease']);
  assert.deepEqual(align.args.slice(0, 4), ['-c', '-P', '16', '4']);
  const files = actions.filter(call => call.args.includes('--dyn-syms')).map(call => call.args.at(-1));
  assert.equal(files.length, 8);
  assert.ok(files.includes('base/lib/arm64-v8a/libelevenex_mobile.so'));
  assert.ok(files.includes('lib/x86_64/libelevenex_jni.so'));
});

test('rejects a wrong ABI, one misaligned segment, an undefined export or an absolute JNI dependency', () => {
  const mobile = elf('arm64-v8a/libelevenex_mobile.so');
  const jni = elf('arm64-v8a/libelevenex_jni.so');
  assert.throws(() => checkElf('x86_64', 'mobile', mobile), /architecture/);
  assert.throws(() => checkElf('arm64-v8a', 'mobile', mobile.replace('0x4000', '0x1000')), /16 KB/);
  assert.throws(() => checkElf('arm64-v8a', 'mobile', mobile.replace('11 ex_mobile_free', 'UND ex_mobile_free')), /ex_mobile_free/);
  assert.throws(() => checkElf('arm64-v8a', 'jni', jni.replace('[lib', '[/tmp/lib')), /basename/);
  assert.throws(() => checkElf('arm64-v8a', 'jni', jni.replace('_next', '_other')), /JNI method next/);
});

test('Unix NDK paths and higher-priority Rust flags retain their argument boundaries', () => {
  const flags = '-Copt-level=2\x1f-L/path with spaces';
  const env = androidEnv({ CARGO_ENCODED_RUSTFLAGS: flags }, 'x86_64-linux-android', 'sdk bin', false);
  assert.equal(env.CC_x86_64_linux_android, join('sdk bin', 'x86_64-linux-android30-clang'));
  assert.equal(env.CARGO_ENCODED_RUSTFLAGS, flags + '\x1f-Clink-arg=--target=x86_64-linux-android30\x1f-Clink-arg=-Wl,-z,max-page-size=16384');
});

for (const [arch, target] of [['arm64', 'aarch64-apple-ios-sim'], ['x86_64', 'x86_64-apple-ios']]) {
  test(`iOS ${arch} checks both archives before the unsigned simulator build`, async t => {
    const context = await fixture(t, 'darwin', { arch });
    const testArgs = arch === 'arm64' ? ['--test', udid] : [];
    await ios(context, testArgs);
    const { calls, root } = context;
    const builds = calls.filter(call => call.command === 'cargo');
    assert.deepEqual(builds.map(call => call.args.at(-3)), [target, 'aarch64-apple-ios']);
    for (const call of builds) {
      assert.equal(call.env.IPHONEOS_DEPLOYMENT_TARGET, '18.4');
      assert.equal(call.args.at(-1), join(root, 'apps/engine/target'));
    }
    const actions = calls.slice(calls.findIndex(call => call.args.includes('phone:build')));
    assert.deepEqual(actions.slice(0, 5).map(call => call.args.at(-1) === 'phone:build' ? 'assets' : call.args[0]),
      ['assets', 'build', 'nm', 'build', 'nm']);
    const scripts = calls.filter(call => call.command === 'sh').map(call => call.args);
    const expected = [['scripts/ios.sh', 'build']];
    if (testArgs.length) expected.push(['scripts/ios.sh', 'test', udid]);
    assert.deepEqual(scripts, expected);
    assert.equal(calls.some(call => call.args[0] === 'simctl'), !!testArgs.length);
  });
}

test('rejects unsupported hosts, signing, malformed IDs and stopped simulators', async t => {
  const context = await fixture(t, 'darwin', { state: 'Shutdown' });
  await assert.rejects(ios({ ...context, platform: 'win32' }, []), /macOS/);
  await assert.rejects(android({ ...context, platform: 'linux', arch: 'arm64' }, []), /Unsupported NDK/);
  await assert.rejects(android(context, ['publish']), /Usage/);
  await assert.rejects(ios(context, ['archive']), /Usage/);
  await assert.rejects(ios(context, ['--test', '-abc']), /Usage/);
  assert.equal(context.calls.length, 0);
  await assert.rejects(ios(context, ['--test', udid]), /already booted/);
  assert.ok(!context.calls.some(call => call.args.includes('test') || call.args.includes('boot')));
});

test('missing symbols and subprocess failures stop packaging', async t => {
  assert.throws(() => verifySymbols('lib.a', ['_ex_mobile_create_suffix'], '_'), /Missing export _ex_mobile_create/);
  const context = await fixture(t, 'darwin');
  const record = context.run;
  context.run = (command, args, options) => args[0] === 'nm' ? '' : record(command, args, options);
  await assert.rejects(ios(context, []), /Missing export/);
  assert.ok(!context.calls.some(call => call.command === 'sh'));
  const options = { cwd: context.root, env: process.env };
  await assert.rejects(run(process.execPath, ['-e', 'process.exit(7)'], options), /exited with 7/);
  await assert.rejects(run(join(context.root, 'missing-tool'), [], options), /Cannot run/);
});

test('missing Android tools and failed phone assets stop before native compilation', async t => {
  const context = await fixture(t, 'darwin');
  await assert.rejects(android(context, []), /JAVA_HOME/);
  const record = context.run;
  context.run = (command, args, options) => {
    if (args.includes('phone:build')) throw new Error('asset failure');
    return record(command, args, options);
  };
  await assert.rejects(ios(context, []), /asset failure/);
  assert.ok(!context.calls.some(call => call.command === 'cargo' || call.command === 'sh'));
});
