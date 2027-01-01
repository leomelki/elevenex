import { stageCodeAssets } from './desktop-code-assets.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { watch } from 'node:fs';
import { access, copyFile, mkdir } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stageRelease } from './desktop-release.mjs';
import { buildDevelopmentEngine, developmentBrowserHost, stageBrowserHost, stagePackagedEngine } from './desktop-engine.mjs';
import { generateDesktopIcons } from './desktop-icons.mjs';
import { phoneTestArgs } from './phone-test-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = join(root, 'apps/desktop');
const renderer = join(root, 'apps/renderer');
const shared = join(root, 'packages/shared');
const desktopRequire = createRequire(join(desktop, 'package.json'));
const rendererRequire = createRequire(join(renderer, 'package.json'));
const tsc = desktopRequire.resolve('typescript/bin/tsc');
const ng = rendererRequire.resolve('@angular/cli/bin/ng.js');
const children = new Set();
let stopping = false;

function launch(entry, args = [], cwd = root, env = {}) {
  return launchCommand(process.execPath, entry ? [entry, ...args] : args, cwd, env);
}

function launchCommand(command, args, cwd = root, env = {}, captureOutput = false) {
  if (stopping) throw new Error('Desktop development is stopping');
  const child = spawn(command, args, {
    cwd, stdio: captureOutput ? ['inherit', 'pipe', 'inherit'] : 'inherit', env: { ...process.env, ...env },
  });
  children.add(child);
  child.once('error', () => children.delete(child));
  child.once('exit', () => children.delete(child));
  return child;
}

function completed(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`Process exited with ${signal ?? code}`)));
  });
}

function run(entry, args, cwd = root) {
  return completed(launch(entry, args, cwd));
}

function compileShared() {
  return run(tsc, ['-p', join(shared, 'tsconfig.json')]);
}

async function compileMain(buildShared = true) {
  await generateDesktopIcons(root);
  await run(tsc, ['-p', join(root, 'packages/browser-network/tsconfig.json')]);
  if (buildShared) await compileShared();
  await run(tsc, ['-p', join(root, 'packages/artefact-preview/tsconfig.json')]);
  await run(tsc, ['-p', join(root, 'packages/browser-inspection/tsconfig.json')]);
  await run(tsc, ['-p', join(root, 'packages/browser-agent/tsconfig.json')]);
  await run(join(root, 'packages/browser-agent/build-worker.mjs'), []);
  await run(tsc, ['-p', join(desktop, 'tsconfig.json')]);
  await stageRelease(root);
  await stageCodeAssets(root);
  // The WebAuthn sheet is a main-owned document styled with the design tokens.
  await copyFile(join(root, 'docs/design-system/project/tokens.css'), join(desktop, 'dist/browser/tokens.css'));
}

async function syncTokens() {
  const source = join(root, 'docs/design-system/project/tokens.css');
  try {
    await access(source);
  } catch {
    throw new Error('Missing docs/design-system/project/tokens.css. Extract the design-system zip into docs/design-system first.');
  }
  const destination = join(renderer, 'src/design-system');
  await mkdir(destination, { recursive: true });
  await copyFile(source, join(destination, 'tokens.css'));
}

async function buildPhone() {
  await run(ng, ['build', '--configuration', 'production,phone'], renderer);
  const profile = join(desktop, '.stage/phone-icons');
  await mkdir(profile, { recursive: true });
  await completed(launchCommand(desktopRequire('electron'), [
    join(root, 'scripts/phone.mjs'), `--user-data-dir=${profile}`,
  ], root, { ELECTRON_RUN_AS_NODE: undefined }));
}

async function build() {
  // Both Angular entries use the same local fonts, icons and shared contracts.
  await Promise.all([compileShared(), syncTokens(), generateDesktopIcons(root)]);
  await Promise.all([compileMain(false), run(ng, ['build'], renderer), buildPhone()]);
}

async function stopChildren() {
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  await Promise.allSettled([...children].map((child) => completed(child)));
}

/**
 * Servers keep what development does apart from the app that people use, and one
 * checkout apart from the others. `--workspace` names a folder that several of
 * them share.
 */
function serverNamespace(args) {
  const at = args.indexOf('--workspace'), name = at < 0 ? root : args[at + 1];
  if (!name || args.length > (at < 0 ? 0 : 2)) throw new Error('Use: pnpm desktop:dev [--workspace <name>]');
  return createHash('sha256').update(name).digest('hex').slice(0, 32);
}

async function dev(args) {
  const namespace = serverNamespace(args);
  const compile = async () => { await compileMain(); await stageBrowserHost(root, developmentBrowserHost(root)); };
  let [engine] = await Promise.all([buildDevelopmentEngine(root), compile(), syncTokens()]);
  const nested = Boolean(process.env['ELEVENEX_TASK_APP_RUNTIME_DIR']);
  const port = nested ? 0 : Number(process.env['ELEVENEX_DESKTOP_PORT'] ?? 4300);
  if (!nested && (!Number.isInteger(port) || port < 1024 || port > 65535)) throw new Error('Invalid ELEVENEX_DESKTOP_PORT');
  let url = nested ? undefined : `http://127.0.0.1:${port}`;
  const serveArgs = ['serve', '--host', '127.0.0.1', '--port', String(port)];
  const server = launchCommand(process.execPath, [ng, ...serveArgs], renderer, {}, nested);
  // Angular reports its actual bound URL for port zero. Probing the usual dev
  // port could attach a nested Electron instance to an unrelated checkout.
  if (server.stdout) {
    let tail = '';
    server.stdout.on('data', bytes => {
      process.stdout.write(bytes);
      if (url) return;
      tail = (tail + stripVTControlCharacters(bytes.toString())).slice(-4096);
      const match = /Local:\s+(http:\/\/127\.0\.0\.1:\d{1,5})\//.exec(tail);
      if (match) url = match[1];
    });
  }
  const serverCompleted = completed(server);
  let serverStopped = false;
  void serverCompleted.finally(() => { serverStopped = true; }).catch(() => undefined);
  let ready = false;
  for (let attempt = 0; attempt < 240; attempt++) {
    if (serverStopped || stopping) throw new Error('Renderer dev server stopped');
    if (!url) { await delay(500); continue; }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) { ready = true; break; }
    } catch { /* Wait for the initial Angular compilation. */ }
    await delay(500);
  }
  if (!ready) throw new Error('Renderer dev server did not become ready');

  const electronPath = desktopRequire('electron');
  let electron;
  let restarting = false;
  let running = false;
  const dirty = new Set();
  let timer;
  const startElectron = () => {
    const env = { ...process.env, ELEVENEX_DESKTOP_DEV_ENGINE: engine, ELEVENEX_RENDERER_URL: url,
      ELEVENEX_DESKTOP_DEV_ENGINES: join(root, 'scripts/server-engine.mjs'), ELEVENEX_DESKTOP_DEV_NAMESPACE: namespace };
    delete env['ELECTRON_RUN_AS_NODE'];
    electron = spawn(electronPath, [desktop], { cwd: root, stdio: 'inherit', env });
    children.add(electron);
    const child = electron;
    child.once('error', (error) => {
      children.delete(child);
      console.error(error);
      process.exitCode = 1;
      void stopChildren();
    });
    child.once('exit', (code) => {
      children.delete(child);
      if (!restarting && !stopping) {
        if (code) process.exitCode = code;
        void stopChildren();
      }
    });
  };
  const rebuild = async () => {
    if (running || stopping) return;
    running = true;
    const changed = new Set(dirty);
    dirty.clear();
    try {
      // Compile before restarting: an error leaves the last good app open.
      if (changed.has('main')) await compile();
      if (changed.has('engine')) engine = await buildDevelopmentEngine(root);
      if (!stopping) {
        restarting = true;
        const exited = completed(electron).catch(() => undefined);
        electron.kill('SIGTERM');
        await exited;
        startElectron();
        restarting = false;
      }
    } catch (error) {
      console.error(error);
    } finally {
      running = false;
      if (dirty.size && !stopping) void rebuild();
    }
  };
  startElectron();
  const watchers = [];
  try {
    const changed = (what, wait) => {
      dirty.add(what);
      clearTimeout(timer);
      timer = setTimeout(() => void rebuild(), wait);
    };
    watchers.push(watch(join(root, 'apps/engine/crates'), { recursive: true }, (_event, file) => {
      // Cargo decides what to compile; tests and documents are none of it.
      if (file && !/[\\/](?:tests|benches)(?:[\\/.]|$)|\.md$/.test(file)) changed('engine', 500);
    }));
    for (const path of [join(desktop, 'src'), join(shared, 'src'), join(root, 'packages/artefact-preview/src'), join(root, 'packages/browser-network/src'), join(root, 'packages/browser-inspection/src'), join(root, 'packages/browser-agent/src'), join(root, 'apps/browser-host/src')]) {
      watchers.push(watch(path, { recursive: true }, () => changed('main', 150)));
    }
    watchers.push(watch(join(root, 'docs/design-system/project/tokens.css'), () => {
      void syncTokens().catch(console.error);
    }));
    await serverCompleted.catch(error => { if (!stopping) throw error; });
  } finally {
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
    await stopChildren();
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void stopChildren(); });

try {
  const [mode, ...args] = process.argv.slice(2);
  switch (mode) {
    case 'dev': await dev(args); break;
    case 'build': await build(); break;
    case 'phone-build':
      await Promise.all([compileShared(), syncTokens(), generateDesktopIcons(root)]);
      await buildPhone();
      break;
    case 'phone-test':
      await Promise.all([compileShared(), syncTokens()]);
      await run(tsc, ['-p', join(renderer, 'tsconfig.phone.json'), '--noEmit']);
      await run(ng, ['test', '--watch=false', '--include', 'src/app/phone/**/*.spec.ts'], renderer);
      break;
    case 'preview':
      await compileMain();
      await syncTokens();
      console.log('Phone preview at http://127.0.0.1:4310/phone');
      await run(ng, ['serve', '--build-target', 'renderer:build:component-preview', '--host', '127.0.0.1', '--port', '4310'], renderer);
      break;
    case 'package':
      // They are drawn by an Electron window, which may not even open beside a compiler that uses every core.
      await generateDesktopIcons(root);
      await Promise.all([build().then(() => stageBrowserHost(root, join(desktop, '.stage/packaged-browser-host'))), stagePackagedEngine(root, args)]);
      await run(desktopRequire.resolve('electron-builder/cli.js'), ['--config', 'electron-builder.json', '--publish', 'never', ...args], desktop);
      break;
    case 'test':
      await compileMain();
      await syncTokens();
      await run(null, await phoneTestArgs(desktop), desktop);
      await run(null, ['--test', 'test/application-identity.test.cjs', 'test/desktop-updates.test.cjs', 'test/task-artefacts.test.cjs'], desktop);
      await run(null, ['--test', 'test/preload.test.cjs', 'test/browser.test.cjs', 'test/native-pointer-input.test.cjs', 'test/browser-element-reference.test.cjs', 'test/browser-source.test.cjs', 'test/browser-framework-source.test.cjs', 'test/browser-files.test.cjs', 'test/browser-webauthn.test.cjs', 'test/browser-presentation.test.cjs', 'test/browser-stream.test.cjs', 'test/code-security.test.cjs', 'test/code-transfers.test.cjs', 'test/code-frame-router.test.cjs', 'test/code-html-preview.test.cjs', 'test/code-artifact.test.cjs', 'test/code-save-recovery.test.cjs', 'test/code-compact-layout.test.cjs', 'test/code-files-focus.test.cjs', 'test/security.test.cjs', 'test/window-chrome.test.cjs', 'test/machines.test.cjs', 'test/connect.test.cjs', 'test/connect-transport.test.cjs', 'test/backend-download.test.cjs', 'test/backend-manager.test.cjs', 'test/engine-process.test.cjs', 'test/backend-client.test.cjs', 'test/backend-gateway.test.cjs', 'test/client-sessions.test.cjs', 'test/terminals.test.cjs', 'test/terminal-forwards.test.cjs', 'test/ipc.test.cjs', 'test/remote.test.cjs', 'test/remote-link.test.cjs', 'test/remote-audit.test.cjs', 'test/remote-recovery.test.cjs', 'test/remote-install.test.cjs', 'test/task-app-view.test.cjs', 'test/ssh-native.test.cjs', 'test/ssh-environment.test.cjs', 'test/remote-local-network.test.cjs', 'test/ssh-agent-native.test.cjs'], desktop);
      await run(null, ['--test', 'scripts/desktop-capture/test/options.test.mjs', 'scripts/desktop-capture/test/lifecycle.test.mjs']);
      await run(null, ['--test', 'scripts/desktop-icons.test.mjs']);
      // ng test transpiles TypeScript; tsc also checks the negative IPC type cases.
      await run(tsc, ['-p', join(renderer, 'tsconfig.spec.json'), '--noEmit']);
      await run(ng, ['test', '--watch=false'], renderer);
      break;
    case 'lint':
      await run(join(dirname(desktopRequire.resolve('eslint/package.json')), 'bin/eslint.js'), [
        '--config', 'apps/desktop/eslint.config.mjs', 'apps/desktop/src', 'apps/renderer/src', 'packages/shared/src', 'packages/artefact-preview/src', 'packages/browser-network/src', 'packages/browser-inspection/src', 'packages/browser-agent/src', 'apps/browser-host/src', '--max-warnings', '0',
        'scripts/phone-host-test.mjs', 'scripts/phone-test-files.mjs',
        'scripts/desktop-shell.mjs', 'scripts/phone.mjs', 'scripts/desktop-engine.mjs', 'scripts/engine-test.mjs', 'scripts/desktop-icons.mjs', 'scripts/desktop-icons-render.cjs', 'scripts/desktop-icons.test.mjs', 'scripts/desktop-release.mjs', 'scripts/server-engine.mjs', 'scripts/musl.mjs', 'scripts/browser-host.mjs', 'scripts/browser-runtime.mjs', 'scripts/desktop-capture', 'apps/renderer/capture', 'apps/renderer/preview', 'apps/desktop/test', 'apps/desktop/eslint.config.mjs',
      ]);
      break;
    default: throw new Error('Use dev, preview, build, phone-build, phone-test, package, test or lint');
  }
} catch (error) {
  console.error(error);
  await stopChildren();
  process.exitCode = 1;
}
