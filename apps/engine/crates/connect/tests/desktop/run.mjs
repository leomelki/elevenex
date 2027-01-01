// Bundles desktop.ts with the desktop's own sources and runs it. Uses the
// workspace's esbuild; installs nothing.
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), repository = resolve(here, '../../../../../..');
// Worktrees can reuse the workspace installation while bundling their own sources.
const installed = process.env.ELEVENEX_TEST_WORKSPACE ?? repository;
const store = join(installed, 'node_modules/.pnpm');
const version = readdirSync(store).filter(name => /^esbuild@\d/.test(name)).sort().at(-1);
if (!version) throw new Error('esbuild is missing. Run pnpm install first.');
const { build } = createRequire(import.meta.url)(join(store, version, 'node_modules/esbuild'));
const output = join(process.env.FOLDER, 'desktop.mjs');
// `node run.mjs --only-bundle` makes a file that needs nothing else.
await build({
  entryPoints: [join(here, 'desktop.ts')], outfile: output, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning',
  nodePaths: [join(installed, 'apps/desktop/node_modules')],
  // Its sources, so that nothing has to be built first and nothing is out of date.
  alias: { '@elevenex/shared': join(repository, 'packages/shared/src/index.ts') },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
if (!process.argv.includes('--only-bundle')) await import(pathToFileURL(output));
