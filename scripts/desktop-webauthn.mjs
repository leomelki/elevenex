import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Keychain access groups are restricted on macOS, including Developer ID
// distribution. Never give an ad-hoc app or Electron helper these claims.
export function touchIdClaims(profile, team, bundle) {
  const app = team + '.' + bundle;
  const group = app + '.webauthn';
  const claims = profile.Entitlements;
  if (!/^[A-Z0-9]{10}$/.test(team ?? '') || profile.ProvisionsAllDevices !== true ||
      !(Date.parse(profile.ExpirationDate) > Date.now()) ||
      claims?.['com.apple.developer.team-identifier'] !== team ||
      claims['com.apple.application-identifier'] !== app ||
      !Array.isArray(claims['keychain-access-groups']) ||
      !claims['keychain-access-groups'].some(entry => entry === group || entry === team + '.*')) {
    throw new Error('Expected an unexpired Developer ID profile authorizing ' + group + ' for ' + app);
  }
  return {
    'com.apple.application-identifier': app,
    'com.apple.developer.team-identifier': team,
    'keychain-access-groups': [group],
  };
}

export async function desktopWebAuthnSigning(desktop) {
  const profile = process.env.ELEVENEX_DESKTOP_WEBAUTHN_PROFILE;
  if (process.platform !== 'darwin' || !profile) return [];
  const stage = join(desktop, '.stage', 'webauthn');
  await mkdir(stage, { recursive: true, mode: 0o700 });
  const embedded = join(stage, 'desktop.provisionprofile');
  await copyFile(resolve(profile), embedded);
  const options = { timeout: 10000, maxBuffer: 8 * 1024 * 1024 };
  const decoded = join(stage, 'profile.plist');
  await run('/usr/bin/security', ['cms', '-D', '-i', embedded, '-o', decoded], options);
  // A full provisioning profile contains dates and binary data. Extract only
  // the fields needed for signing, preserving types and ignoring other grants.
  const extract = async (path, type) => (await run('/usr/bin/plutil',
    ['-extract', path, 'raw', '-expect', type, '-n', '-o', '-', decoded], options)).stdout;
  const [expires, distribution, entitlements, config] = await Promise.all([
    extract('ExpirationDate', 'date'), extract('ProvisionsAllDevices', 'bool'),
    run('/usr/bin/plutil', ['-extract', 'Entitlements', 'json', '-o', '-', decoded], options),
    readFile(join(desktop, 'electron-builder.json'), 'utf8'),
  ]);
  const claims = touchIdClaims({
    ExpirationDate: expires, ProvisionsAllDevices: distribution === 'true',
    Entitlements: JSON.parse(entitlements.stdout),
  }, process.env.APPLE_TEAM_ID, JSON.parse(config).appId);
  // Extend the locked builder's main-app defaults. Helpers keep their defaults.
  const builder = createRequire(join(desktop, 'package.json')).resolve('electron-builder');
  const template = createRequire(builder).resolve('app-builder-lib/templates/entitlements.mac.plist');
  const file = join(stage, 'entitlements.plist');
  await copyFile(template, file);
  for (const [key, value] of Object.entries(claims)) {
    await run('/usr/bin/plutil', ['-insert', key.replaceAll('.', '\\.'), '-json', JSON.stringify(value), file], options);
  }
  return ['-c.mac.entitlements=' + file, '-c.mac.provisioningProfile=' + embedded,
    '-c.extraMetadata.webAuthnAccessGroup=' + claims['keychain-access-groups'][0]];
}
