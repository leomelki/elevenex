import { join } from 'node:path';
import { buildAssets, buildLibrary, verifySymbols } from './build.mjs';

async function checkSimulator(run, options, udid) {
  const json = await run('xcrun', ['simctl', 'list', 'devices', 'booted', '--json'], options);
  const devices = Object.entries(JSON.parse(json).devices);
  if (!devices.some(([runtime, list]) => runtime.includes('.iOS-') &&
    list.some(device => device.state === 'Booted' && device.udid.toUpperCase() === udid.toUpperCase()))) {
    throw new Error('Tests require the UDID of an already booted, disposable iOS simulator');
  }
}

export async function ios(context, args) {
  if (context.platform !== 'darwin') throw new Error('phone:ios requires macOS and Xcode 16.3 or later');
  const [flag, udid] = args;
  if (args.length && (args.length !== 2 || flag !== '--test' ||
    !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(udid))) {
    throw new Error('Usage: pnpm phone:ios [--test <booted simulator UDID>]');
  }
  const { root, run } = context;
  const env = { ...context.env, IPHONEOS_DEPLOYMENT_TARGET: '18.4' };
  const cwd = join(root, 'apps/ios');
  const options = { cwd, env, capture: true };
  // Match scripts/ios.sh, including on Macs where Node runs under Rosetta.
  const arch = await run('uname', ['-m'], options);
  const simulator = { arm64: 'aarch64-apple-ios-sim', x86_64: 'x86_64-apple-ios' }[arch];
  if (!simulator) throw new Error(`Unsupported simulator architecture ${arch}`);
  await run('xcode-select', ['-p'], options);
  await run('xcodebuild', ['-checkFirstLaunchStatus'], options);
  for (const sdk of ['iphonesimulator', 'iphoneos']) {
    const version = await run('xcrun', ['--sdk', sdk, '--show-sdk-version'], options);
    const [major, minor] = version.split('.').map(Number);
    if (!(major > 18 || (major === 18 && minor >= 4))) throw new Error(`Need ${sdk} SDK 18.4 or later`);
  }
  await buildAssets(context);
  // Both Xcode configurations and ios.sh link from this exact directory.
  for (const target of [simulator, 'aarch64-apple-ios']) {
    const path = await buildLibrary({ ...context, env }, target, join(root, 'apps/engine/target'), 'a');
    const symbols = await run('xcrun', ['nm', '-gUj', path], options);
    verifySymbols(path, symbols.split(/\s+/), '_');
    console.log(`Verified ${path}`);
  }
  await run('sh', ['scripts/ios.sh', 'build'], { cwd, env });
  if (udid) {
    await checkSimulator(run, options, udid);
    await run('sh', ['scripts/ios.sh', 'test', udid], { cwd, env });
  }
}
