// Bundles check.ts with the desktop's own sources and runs it against the engine
// named in the environment. Uses the workspace's esbuild; installs nothing.
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repository = resolve(here, '../../../../../..');
const store = join(repository, 'node_modules/.pnpm');
const version = readdirSync(store).filter(name => /^esbuild@\d/.test(name)).sort().at(-1);
if (!version) throw new Error('esbuild is missing. Run pnpm install first.');
const { build } = createRequire(import.meta.url)(join(store, version, 'node_modules/esbuild'));

const output = join(process.env.ENGINE_FOLDER, 'check.mjs');
await build({
  entryPoints: [join(here, 'check.ts')], outfile: output, bundle: true, platform: 'node', format: 'esm',
  target: 'node22', logLevel: 'warning', external: ['electron'],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  alias: {
    '@elevenex/shared/backend-http': join(repository, 'packages/shared/src/backend-http/index.ts'),
    '@elevenex/shared': join(repository, 'packages/shared/src/index.ts'),
  },
});
await import(pathToFileURL(output));
