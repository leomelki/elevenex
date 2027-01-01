import { fileURLToPath } from 'node:url';
import { android } from './phone-native/android.mjs';
import { ios } from './phone-native/ios.mjs';
import { run } from './phone-native/build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [platform, ...args] = process.argv.slice(2);
try {
  const env = { ...process.env, NG_CLI_ANALYTICS: 'false', RUSTUP_AUTO_INSTALL: '0' };
  const context = { root, env, run, platform: process.platform, arch: process.arch };
  const build = platform === 'android' ? android : platform === 'ios' ? ios : undefined;
  if (!build) throw new Error('Use pnpm phone:android or pnpm phone:ios');
  await build(context, args);
} catch (error) {
  console.error(`Phone build failed. ${error.message}`);
  process.exitCode = 1;
}
