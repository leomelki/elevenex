import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, constants, lstat, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

export async function verifyInstaller(file: string, expected: string): Promise<void> {
  const info = await lstat(file);
  if (!info.isFile() || !info.size || info.size > 1024 ** 3) throw new Error('Invalid installer');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error('Installer has changed');
}

/** Keep Windows download reputation checks. Signed installations also require
 * the publisher of the new installer to match the running app. */
export async function prepareWindows(file: string): Promise<void> {
  const system = process.env['SystemRoot'];
  if (!system || !isAbsolute(system)) throw new Error('Missing Windows system directory');
  const powershell = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    '$current = Get-AuthenticodeSignature -LiteralPath $env:ELEVENEX_CURRENT',
    '$next = Get-AuthenticodeSignature -LiteralPath $env:ELEVENEX_NEXT',
    "if ($current.Status -ne 'NotSigned' -and ($current.Status -ne 'Valid' -or $next.Status -ne 'Valid' -or $current.SignerCertificate.Subject -cne $next.SignerCertificate.Subject)) { exit 1 }",
    "if ($next.Status -notin 'Valid','NotSigned') { exit 1 }",
  ].join('\n')], { cwd: system, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024,
    env: { ...process.env, ELEVENEX_CURRENT: process.execPath, ELEVENEX_NEXT: file } });
  await writeFile(file + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
}

/** AppImages often live on another filesystem. Copy alongside the running
 * image and verify before the single atomic rename, preserving the original on failure. */
export async function replaceAppImage(file: string, expected: string, image: string, mount: string, executable: string): Promise<void> {
  if (!isAbsolute(image) || !isAbsolute(mount) || !/\.AppImage$/i.test(image)
      || await realpath(mount) !== dirname(await realpath(executable))) throw new Error('Unknown AppImage location');
  const before = await lstat(image);
  if (!before.isFile() || before.uid !== process.getuid?.()) throw new Error('Not a user AppImage');
  const handle = await open(image, 'r');
  try {
    const header = Buffer.alloc(11);
    await handle.read(header, 0, header.length, 0);
    if (header.toString('hex', 8) !== '414902') throw new Error('Not a type 2 AppImage');
  } finally { await handle.close(); }
  const adjacent = image + '.' + randomUUID();
  await copyFile(file, adjacent, constants.COPYFILE_EXCL);
  try {
    await verifyInstaller(adjacent, expected);
    await chmod(adjacent, 0o755);
    const now = await lstat(image);
    if (before.ino !== now.ino || before.dev !== now.dev) throw new Error('AppImage changed');
    await rename(adjacent, image);
  } finally { await rm(adjacent, { force: true }); }
}
