import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), require = createRequire(import.meta.url);

/** Loaded from the disk by themselves, or read from it, so they are delivered as they are. */
const DRIVERS = ['patchright-core', 'patchright'];
const TOO_OLD = "if (Number(process.versions.node.split('.')[0]) < 22) { console.error('Node.js ' + process.versions.node + ' is too old for the browser.'); process.exit(69); }";

/** The packages of this repository are used as they were compiled. */
export function compilePackages() {
  const tsc = require.resolve('typescript/bin/tsc');
  for (const name of ['shared', 'browser-network', 'browser-inspection', 'browser-agent']) {
    const folder = join(here, '../../packages', name);
    const run = (...args) => {
      const { status } = spawnSync(process.execPath, args, { cwd: folder, stdio: 'inherit' });
      if (status !== 0) throw new Error(`packages/${name} does not compile.`);
    };
    run(tsc, '-p', 'tsconfig.json');
    if (existsSync(join(folder, 'build-worker.mjs'))) run('build-worker.mjs');
  }
}

export async function bundle(entry, outfile) {
  await build({
    entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    external: [...DRIVERS, 'patchright/test', 'ffmpeg-static'],
    banner: { js: TOO_OLD }, sourcemap: 'linked', sourcesContent: false, legalComments: 'none', logLevel: 'warning',
  });
}

/** Everything another machine needs beside a Node: dist and its two or three packages. */
export function stage(target, { ffmpeg = true } = {}) {
  rmSync(target, { recursive: true, force: true });
  mkdirSync(join(target, 'node_modules'), { recursive: true });
  cpSync(join(here, 'dist/main.cjs'), join(target, 'main.cjs'));
  const licenses = join(here, '../../scripts/third-party/patchright');
  for (const name of [...DRIVERS, ...(ffmpeg ? ['ffmpeg-static'] : [])]) {
    const source = realpathSync(dirname(require.resolve(name + '/package.json')));
    cpSync(source, join(target, 'node_modules', name), { recursive: true, dereference: true, filter: path => !path.slice(source.length).includes('node_modules') });
    if (DRIVERS.includes(name)) for (const file of ['LICENSE', 'NOTICE']) cpSync(join(licenses, file), join(target, 'node_modules', name, file));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  compilePackages();
  await bundle(join(here, 'src/main.ts'), join(here, 'dist/main.cjs'));
  const at = process.argv.indexOf('--stage');
  if (at > 0) stage(process.argv[at + 1] ?? join(here, 'dist/stage'), { ffmpeg: !process.argv.includes('--without-ffmpeg') });
}
