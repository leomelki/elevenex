import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle, compilePackages } from './build.mjs';

const here = dirname(fileURLToPath(import.meta.url)), out = join(here, 'dist/test');
// Names of tests to run, all by default. The browser is the one the machine has.
const wanted = process.argv.slice(2);
rmSync(out, { recursive: true, force: true });
if (!process.env['REUSE_PACKAGES']) compilePackages();
await bundle(join(here, 'src/main.ts'), join(here, 'dist/main.cjs'));
const names = readdirSync(join(here, 'test')).filter(name => name.endsWith('.test.ts') && (!wanted.length || wanted.some(part => name.includes(part))));
for (const name of names) await bundle(join(here, 'test', name), join(out, name.replace('.ts', '.cjs')));
const { status } = spawnSync(process.execPath, ['--enable-source-maps', '--test', '--test-concurrency=2', '--test-timeout=120000', ...names.map(name => join(out, name.replace('.ts', '.cjs')))],
  { cwd: here, stdio: 'inherit', env: { ...process.env, BROWSER_HOST: join(here, 'dist'), NODE_ENV: 'test' } });
process.exitCode = status ?? 1;
