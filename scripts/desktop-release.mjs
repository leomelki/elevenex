import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { releasedEngines } from './server-engine.mjs';

/**
 * Write into the app which release it is, and which engines it brings to other
 * machines: the exact files, by checksum. `ELEVENEX_SERVER_ENGINES` is the folder
 * they were built into. An app that is packaged without them works as well, but
 * only with this computer and with those that share themselves.
 */
export async function stageRelease(root) {
  const dist = join(root, 'apps/desktop/dist');
  const version = process.env['ELEVENEX_BACKEND_VERSION']
    ?? (await promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })).stdout.trim();
  const tag = process.env['ELEVENEX_RELEASE_TAG'] ?? `runtime-${version}`;
  if (!/^[a-f0-9]{40}$/.test(version) || tag !== `runtime-${version}` && !new RegExp(`^runtime-pr-[1-9]\\d*-${version}$`).test(tag))
    throw new Error('The release tag does not match its revision');
  const channel = process.env['ELEVENEX_DESKTOP_CHANNEL'];
  const build = Number(process.env['GITHUB_RUN_NUMBER']);
  if (channel && (!['master', 'main', 'feat/new-ui'].includes(channel) || !Number.isSafeInteger(build) || build < 1 || tag !== `runtime-${version}`)) {
    throw new Error('Invalid desktop release channel or build number');
  }
  await writeFile(join(dist, 'backend-release.json'), `${JSON.stringify({ version, tag, ...(channel ? { channel, build } : {}) })}\n`);
  const engines = process.env['ELEVENEX_SERVER_ENGINES'] ? await releasedEngines(process.env['ELEVENEX_SERVER_ENGINES'], tag) : {};
  await writeFile(join(dist, 'engines.json'), `${JSON.stringify(engines)}\n`);
}
