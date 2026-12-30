import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

/**
 * `node scripts/browser-host.mjs <folder>` packs what the engine of a server
 * fetches when an agent wants a browser there for the first time. It is the same
 * for every system, because it has no ffmpeg. Its checksum goes into the engines
 * that are built afterwards, see `server-engine.mjs`.
 */
const browserHostArchive = 'elevenex-browser-host.tar.gz';
const [directory] = process.argv.slice(2);
if (!directory) throw new Error('Use: browser-host.mjs <folder>');
const { bundle, compilePackages, stage } = await import('../apps/browser-host/build.mjs');
const host = fileURLToPath(new URL('../apps/browser-host', import.meta.url)), staged = join(resolve(directory), 'browser-host');
compilePackages();
await bundle(join(host, 'src/main.ts'), join(host, 'dist/main.cjs'));
await mkdir(directory, { recursive: true });
stage(staged, { ffmpeg: false });
await promisify(execFile)('tar', ['-czf', '../' + browserHostArchive, ...await readdir(staged)], { cwd: staged });
await rm(staged, { recursive: true });
const digest = createHash('sha256').update(await readFile(join(directory, browserHostArchive))).digest('hex');
await writeFile(join(directory, browserHostArchive + '.sha256'), `${digest}  ${browserHostArchive}\n`);
console.log(digest);
