import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
const cwd = join(root, 'phone-auth');
// Cargo build scripts do not need code-signing or notarization credentials.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:CSC_|APPLE_|GH_|GITHUB_TOKEN|WINDOWS_CERT)/.test(name)));
const cargo = args => promisify(execFile)('cargo', args, { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 900000 });

// Use a Cargo path override in the build tree. Never edit the user's registry.
// The locked source and all of its transitive dependencies stay pinned.
export async function buildPhoneHelper(test = false) {
  const host = (await cargo(['-vV'])).stdout.match(/^host: (.+)$/m)?.[1].trim();
  if (!host) throw new Error('Cannot determine the phone helper host');
  const metadata = JSON.parse((await cargo(['metadata', '--locked', '--format-version', '1', '--filter-platform', host])).stdout);
  const dependency = metadata.packages.find(pkg => pkg.name === 'webauthn-authenticator-rs' && pkg.version === '0.6.3');
  if (!dependency?.source?.startsWith('registry+')) throw new Error('Expected the locked WebAuthn client library');
  const source = dirname(dependency.manifest_path);
  const addition = await readFile(join(cwd, 'phone-command.rs'), 'utf8');
  const fingerprint = createHash('sha256').update(dependency.id).update(addition).digest('hex');
  const override = join(cwd, 'target', 'phone-webauthn');
  const stamp = join(override, '.adapter');
  // Preserve timestamps on warm dev builds so Cargo can reuse the library.
  if (await readFile(stamp, 'utf8').catch(() => '') !== fingerprint) {
    await mkdir(override, { recursive: true });
    await copyFile(join(source, 'Cargo.toml'), join(override, 'Cargo.toml'));
    await cp(join(source, 'src'), join(override, 'src'), { recursive: true });
    const ctap = join('src', 'ctap2', 'ctap20.rs');
    await writeFile(join(override, ctap), await readFile(join(source, ctap), 'utf8') + '\n' + addition);
    await writeFile(stamp, fingerprint);
  }
  const config = 'paths = [' + JSON.stringify(override) + ']';
  // Share the release dependency build between CI tests and packaging.
  const args = ['--locked', '--config', config];
  if (!test || process.env.CI) args.push('--release');
  const result = await cargo([test ? 'test' : 'build', ...args]);
  if (test) { process.stdout.write(result.stdout); return; }
  const stage = join(root, '.stage', 'phone-auth');
  await mkdir(stage, { recursive: true });
  const name = 'elevenex-phone-auth' + (process.platform === 'win32' ? '.exe' : '');
  await copyFile(join(metadata.target_directory, 'release', name), join(stage, name));
  for (const file of ['NOTICE.txt', 'phone-command.rs']) await copyFile(join(cwd, file), join(stage, file));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildPhoneHelper(process.argv.includes('--test'));
}
