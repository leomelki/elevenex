// CI only. The local release command remains offline and unsigned.
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { androidTools, buildAndroidLibraries, checkWrapper } from '../../scripts/phone-native/android.mjs';
import { checkPackage } from '../../scripts/phone-native/android-package.mjs';
import { requireFile, run } from '../../scripts/phone-native/build.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cwd = join(root, 'apps/android');
const { env, platform, arch } = process;
const context = { root, run, env, platform, arch };
const [mode, flag, ...rest] = process.argv.slice(2);
if (!['check', 'apk'].includes(mode) || (flag && flag !== '--offline') || rest.length) {
  throw new Error('Usage: android.mjs check|apk [--offline]');
}
const offline = flag === '--offline';
const java = join(env.JAVA_HOME, platform === 'win32' ? 'bin/java.exe' : 'bin/java');
const wrapper = join(cwd, 'gradle/wrapper/gradle-wrapper.jar');
const args = ['-jar', wrapper, '--no-daemon', '--no-scan', '--build-cache', '--max-workers=2',
  '-Pandroid.builder.sdkDownload=false', ...(offline ? ['--offline'] : []),
  ':app:check', ':app:lintDebug', ':app:lintRelease', ':app:compileDebugAndroidTestJavaWithJavac'];

if (mode === 'check') {
  if (offline) await checkWrapper(cwd, env.GRADLE_USER_HOME);
  await run(java, args, { cwd, env });
} else {
  const tools = await androidTools(context, cwd, { offline });
  const directory = resolve(root, env.CARGO_TARGET_DIR);
  // phone-host's release build validates and embeds these assets. Also check the
  // actual packaged libraries against the current entry, even on a warm runner.
  const index = await readFile(await requireFile(join(root, 'apps/desktop/phone/index.html'), 'phone entry'));
  await buildAndroidLibraries(context, tools, directory);
  await run(java, [...args, '-PphoneAbis=arm64-v8a,x86_64', `-PmobileTargetDir=${directory}`, ':app:assembleDebug'], { cwd, env });
  const apk = await requireFile(join(cwd, 'app/build/outputs/apk/debug/app-debug.apk'), 'debug APK');
  const signer = join(env.ANDROID_HOME, 'build-tools/36.0.0/lib/apksigner.jar');
  await run(java, ['-jar', signer, 'verify', '--verbose', apk], { cwd, env });
  await run(tools.zipalign, ['-c', '-P', '16', '4', apk], { cwd, env });
  await checkPackage(context, tools, apk, '', index);
  console.log(`Checked ${apk}`);
}
