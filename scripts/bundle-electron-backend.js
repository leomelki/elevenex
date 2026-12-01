const { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const backendRoot = path.join(repoRoot, 'apps', 'backend');
const backendDistEntry = path.join(backendRoot, 'dist', 'main.js');
const backendBundleRoot = path.join(backendRoot, 'bundle');
const backendBundleEntry = path.join(backendBundleRoot, 'main.cjs');
const EXTERNAL_MODULES = [
  'patchright-core',
  'patchright',
  'ffmpeg-static',
  'better-sqlite3',
  'node-pty',
  '@vscode/ripgrep',
  // Ships a native .node binding, so it has to stay a real require against the
  // staged node_modules rather than being inlined into main.cjs.
  'onnxruntime-node',
  '@nestjs/microservices',
  '@nestjs/microservices/microservices-module',
];

/**
 * Transformers.js requires `sharp` at the top of its Node build for image
 * pipelines. The backend only ever runs its speech pipeline, so stubbing the
 * import keeps a ~30 MB native image library — and a second per-platform
 * binary to stage and sign — out of the packaged app entirely.
 */
const SHARP_STUB = `
const unavailable = () => {
  throw new Error('Image processing is not available in this build.');
};
module.exports = unavailable;
module.exports.default = unavailable;
`;

function createSharpStubPlugin() {
  return {
    name: 'stub-sharp',
    setup(build) {
      build.onResolve({ filter: /^sharp$/ }, () => ({
        path: 'sharp',
        namespace: 'sharp-stub',
      }));
      build.onLoad({ filter: /.*/, namespace: 'sharp-stub' }, () => ({
        contents: SHARP_STUB,
        loader: 'js',
      }));
    },
  };
}

function findEsbuildModule() {
  const pnpmRoot = path.join(repoRoot, 'node_modules', '.pnpm');
  if (!existsSync(pnpmRoot)) {
    throw new Error('Could not find node_modules/.pnpm to resolve esbuild');
  }

  const candidates = readdirSync(pnpmRoot)
    .filter((entry) => entry.startsWith('esbuild@'))
    .map((entry) => path.join(pnpmRoot, entry, 'node_modules', 'esbuild', 'lib', 'main.js'))
    .filter((candidate) => existsSync(candidate))
    .sort()
    .reverse();

  if (candidates.length === 0) {
    throw new Error('Could not locate esbuild in node_modules/.pnpm');
  }

  return candidates[0];
}

function findPnpmPackageRoot(packageName) {
  const pnpmRoot = path.join(repoRoot, 'node_modules', '.pnpm');
  const packageSuffix = path.join('node_modules', ...packageName.split('/'), 'package.json');

  const candidates = readdirSync(pnpmRoot)
    .map((entry) => path.join(pnpmRoot, entry, packageSuffix))
    .filter((candidate) => existsSync(candidate))
    .sort()
    .reverse();

  if (candidates.length === 0) {
    throw new Error(`Could not resolve ${packageName} from pnpm store`);
  }

  return path.dirname(candidates[0]);
}

function createPnpmAliasPlugin(packageName, entryField = 'main') {
  return {
    name: `alias-${packageName.replace(/[\/@]/g, '-')}`,
    setup(build) {
      build.onResolve({ filter: new RegExp(`^${packageName.replace('/', '\\/')}$`) }, () => {
        const packageRoot = findPnpmPackageRoot(packageName);
        const packageJson = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
        return {
          path: path.join(packageRoot, packageJson[entryField] || 'index.js'),
        };
      });
    },
  };
}

async function main() {
  if (!existsSync(backendDistEntry)) {
    throw new Error(`Backend build output is missing: ${backendDistEntry}`);
  }

  rmSync(backendBundleRoot, { recursive: true, force: true });
  mkdirSync(backendBundleRoot, { recursive: true });
  // Runtime-read shell adapters must travel with the single-file backend.
  cpSync(path.join(backendRoot, 'src/user-terminal/shell-integration/scripts'),
    path.join(backendBundleRoot, 'shell-integration/scripts'), { recursive: true });

  const bin = path.join(backendBundleRoot, 'bin');
  cpSync(path.join(backendRoot, 'bin'), bin, { recursive: true });
  if (process.platform === 'darwin') {
    const { buildMacAppDisplay } = require('./build-task-app-macos.cjs');
    await buildMacAppDisplay({ binDirectory: bin });
  } else if (process.platform === 'win32') {
    const { buildWindowsAppDisplay } = require('./build-task-app-windows.cjs');
    await buildWindowsAppDisplay({ outputPath: path.join(bin, 'task-app-windows.exe') });
  }

  const esbuild = require(findEsbuildModule());
  await esbuild.build({
    entryPoints: [backendDistEntry],
    outfile: backendBundleEntry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    // ESM-only dependencies such as the Claude Agent SDK use import.meta.url
    // both to create a package-scoped require and to resolve adjacent runtime
    // files. esbuild otherwise replaces import.meta with an empty object when
    // emitting CommonJS, which makes the embedded backend crash at startup.
    // Give bundled modules the equivalent URL of the generated main.cjs file.
    banner: {
      js: "const __elevenexImportMetaUrl = require('node:url').pathToFileURL(__filename).href;",
    },
    define: {
      'import.meta.url': '__elevenexImportMetaUrl',
    },
    sourcemap: true,
    sourcesContent: true,
    minify: false,
    legalComments: 'none',
    external: EXTERNAL_MODULES,
    plugins: [
      createPnpmAliasPlugin('express'),
      // jsonc-parser's UMD `main` hands `require` to a factory, so esbuild
      // cannot see its ./impl/* requires and leaves them dangling in main.cjs.
      // Its ESM `module` build uses static imports that bundle correctly.
      createPnpmAliasPlugin('jsonc-parser', 'module'),
      createSharpStubPlugin(),
    ],
    logLevel: 'info',
  });

  // Keep the Whisper adapter with the engine. Inject the verified ONNX module
  // when loading it so rebuilding the adapter cannot invalidate native assets.
  await esbuild.build({
    stdin: { contents: "import * as transformers from '@huggingface/transformers'; module.exports = transformers;", resolveDir: backendRoot },
    outfile: path.join(backendBundleRoot, 'whisper.cjs'),
    bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    banner: { js: "module.exports = function loadWhisper(__elevenexOnnx) { const module = { exports: {} }; const __elevenexImportMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
    footer: { js: 'return module.exports; };' },
    define: { 'import.meta.url': '__elevenexImportMetaUrl' },
    plugins: [createSharpStubPlugin(), {
      name: 'runtime-component-onnx',
      setup(build) {
        build.onResolve({ filter: /^onnxruntime-node$/ }, () => ({ path: 'onnxruntime-node', namespace: 'runtime-component' }));
        build.onLoad({ filter: /.*/, namespace: 'runtime-component' }, () => ({ contents: 'module.exports = __elevenexOnnx;' }));
      },
    }],
    legalComments: 'none',
  });
  await esbuild.build({
    entryPoints: [path.join(repoRoot, 'apps/desktop/src/backend/component-installer.ts')],
    outfile: path.join(backendBundleRoot, 'runtime-component-installer.cjs'),
    bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  });

  // Standalone administrative entry: loading it must not start the backend or
  // import native agent/database/PTY dependencies.
  await esbuild.build({
    entryPoints: [path.join(backendRoot, 'dist/browser-host/cli.js')],
    outfile: path.join(backendBundleRoot, 'browser-setup.cjs'),
    bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    external: ['patchright-core'], sourcemap: true,
  });

  // Screen parsing runs outside the backend event loop in local and SSH builds.
  await esbuild.build({
    entryPoints: [path.join(backendRoot, 'dist/user-terminal/screen/terminal-screen-worker.js')],
    outfile: path.join(backendBundleRoot, 'terminal-screen-worker.cjs'),
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: true,
  });

  // Pi loads the mission extension in its own CLI process, outside main.cjs.
  await esbuild.build({
    entryPoints: [path.join(backendRoot, 'src', 'pi-runtime', 'pi-agent-extension.ts')],
    outfile: path.join(backendBundleRoot, 'pi-agent-extension.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // The MCP stdio client bundles cross-spawn, whose CommonJS dependencies
    // still require Node built-ins when this extension is loaded as ESM.
    banner: {
      js: "import { createRequire as __elevenexPiCreateRequire } from 'node:module'; const require = __elevenexPiCreateRequire(import.meta.url);",
    },
    logLevel: 'info',
  });

  console.log(`Electron backend bundle written to ${backendBundleEntry}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
