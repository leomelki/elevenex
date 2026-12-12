const { existsSync, lstatSync, readdirSync, rmSync, statSync } = require('fs');
const { execFileSync, spawnSync } = require('child_process');
const path = require('path');
const { formatSize, getDirectorySize } = require('./runtime-stage-utils');

const repoRoot = path.resolve(__dirname, '..');
const electronAppRoot = path.join(repoRoot, 'apps', 'electron');
const stageBaseRoot = process.env.ELEVENEX_BACKEND_STAGE_ROOT || path.join(repoRoot, 'apps', 'electron', '.stage');
const stageBackendRoot = path.join(stageBaseRoot, 'backend');
const archivePath = path.join(stageBaseRoot, 'backend.tar.gz');
const STAGED_NODE_MODULES_ROOT = path.join(stageBackendRoot, 'node_modules');
// Raised from 110 MB when offline dictation added ONNX Runtime, whose
// single-platform binaries are ~35-60 MB depending on the host. Kept just above
// the expected total so an unintended addition still trips it.
const STAGED_BACKEND_WARN_THRESHOLD_BYTES = 175 * 1024 * 1024;
const NODE_PTY_PLATFORM_PREBUILDS_ROOT = path.join(
  STAGED_NODE_MODULES_ROOT,
  'node-pty',
  'prebuilds',
  `${process.platform}-${process.arch}`,
);
/** Keep in step with apps/backend/src/speech-to-text/local-whisper/whisper-platform.ts. */
const ONNXRUNTIME_SUPPORTED_TARGETS = new Set([
  'darwin-arm64',
  'linux-arm64',
  'linux-x64',
  'win32-arm64',
  'win32-x64',
]);
const ONNXRUNTIME_TARGET_SUPPORTED = ONNXRUNTIME_SUPPORTED_TARGETS.has(
  `${process.platform}-${process.arch}`,
);
const ONNXRUNTIME_BINDING_PATH = path.join(
  STAGED_NODE_MODULES_ROOT,
  'onnxruntime-node',
  'bin',
  'napi-v6',
  process.platform,
  process.arch,
  'onnxruntime_binding.node',
);
const REQUIRED_NATIVE_RUNTIME_ARTIFACTS = [
  {
    label: 'better-sqlite3',
    alternatives: [
      path.join(STAGED_NODE_MODULES_ROOT, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'),
    ],
  },
  {
    label: 'node-pty pty',
    alternatives: [
      path.join(STAGED_NODE_MODULES_ROOT, 'node-pty', 'build', 'Release', 'pty.node'),
      path.join(NODE_PTY_PLATFORM_PREBUILDS_ROOT, 'pty.node'),
    ],
  },
  // Required only where ONNX Runtime publishes an addon. Building on an Intel
  // Mac must still produce a working app — one whose offline dictation reports
  // itself unavailable — rather than failing the package step.
  ...(ONNXRUNTIME_TARGET_SUPPORTED
    ? [
        {
          label: 'onnxruntime-node binding',
          alternatives: [ONNXRUNTIME_BINDING_PATH],
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          label: 'node-pty conpty',
          alternatives: [
            path.join(STAGED_NODE_MODULES_ROOT, 'node-pty', 'build', 'Release', 'conpty.node'),
            path.join(NODE_PTY_PLATFORM_PREBUILDS_ROOT, 'conpty.node'),
          ],
        },
      ]
    : []),
];
const FINAL_RUNTIME_PACKAGE_PLANS = {
  // The Patchright driver stays external to main.cjs. Keep its loader, browser
  // registry, installer CLI and platform helpers together; Chromium is
  // installed later. Staging restores the LICENSE/NOTICE its npm packages omit.
  'patchright': {
    files: ['package.json', 'index.js', 'index.mjs', 'test.js', 'test.mjs', 'LICENSE', 'NOTICE', 'ThirdPartyNotices.txt'],
    directories: ['lib'],
  },
  'patchright-core': {
    files: ['package.json', 'index.js', 'index.mjs', 'cli.js', 'browsers.json', 'LICENSE', 'NOTICE', 'ThirdPartyNotices.txt'],
    directories: ['lib', 'bin'],
  },
  // The backend resolves this executable beside the package manifest. The npm
  // download helpers are installation-only and can still be pruned.
  'ffmpeg-static': {
    files: ['package.json', 'index.js', 'LICENSE', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'],
    optionalFiles: ['ffmpeg.LICENSE', 'ffmpeg.README'],
  },
  'better-sqlite3': {
    // Keep the runtime binding at the path used by bindings, without build
    // objects, static libraries, or the test extension.
    files: ['package.json', 'LICENSE', 'build/Release/better_sqlite3.node'],
    directories: ['lib'],
  },
  'node-pty': {
    files: ['package.json', 'LICENSE'],
    directories: ['lib'],
    optionalDirectories: ['build/Release', `prebuilds/${process.platform}-${process.arch}`],
  },
  '@vscode/ripgrep': {
    files: ['package.json', 'LICENSE'],
    directories: ['lib'],
  },
  '@vscode/ripgrep-darwin-arm64': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-darwin-x64': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-linux-arm64': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-linux-arm': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-linux-ia32': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-linux-ppc64': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-linux-riscv64': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-linux-s390x': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-linux-x64': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-win32-arm64': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-win32-ia32': {
    files: ['package.json'],
    directories: ['bin'],
  },
  '@vscode/ripgrep-win32-x64': {
    files: ['package.json'],
    directories: ['bin'],
  },
  // `dist/binding.js` resolves its addon through
  // `bin/napi-v6/<platform>/<arch>/`, so that one directory is the only part of
  // the ~210 MB multi-platform payload the packaged app can use.
  'onnxruntime-node': {
    files: ['package.json'],
    directories: ['dist', 'lib'],
    optionalDirectories: [`bin/napi-v6/${process.platform}/${process.arch}`],
  },
  'onnxruntime-common': {
    files: ['package.json'],
    directories: ['dist', 'lib'],
  },
  '@openai/codex-sdk': {
    files: ['package.json', 'LICENSE'],
    directories: ['dist'],
  },
  '@anthropic-ai/claude-agent-sdk': {
    files: ['package.json'],
  },
  bindings: {
    files: ['package.json', 'bindings.js', 'LICENSE.md'],
    optionalFiles: ['README.md'],
    optionalDirectories: [],
  },
  'file-uri-to-path': {
    files: ['package.json', 'index.js', 'LICENSE'],
  },
};

function keepOnly(packageRoot, plan) {
  if (!existsSync(packageRoot)) {
    return;
  }

  const keep = new Set();
  const addKeep = (relativePath) => {
    keep.add(path.normalize(relativePath));
  };
  for (const relativePath of plan.files || []) {
    addKeep(relativePath);
  }
  for (const relativePath of plan.optionalFiles || []) {
    if (existsSync(path.join(packageRoot, relativePath))) {
      addKeep(relativePath);
    }
  }
  for (const relativePath of plan.directories || []) {
    addKeep(relativePath);
  }
  for (const relativePath of plan.optionalDirectories || []) {
    if (existsSync(path.join(packageRoot, relativePath))) {
      addKeep(relativePath);
    }
  }

  pruneToKeep(packageRoot, keep);
}

function shouldKeepPath(relativePath, keepPaths) {
  for (const keepPath of keepPaths) {
    if (keepPath === relativePath) {
      return true;
    }
    if (keepPath.startsWith(`${relativePath}${path.sep}`)) {
      return true;
    }
    if (relativePath.startsWith(`${keepPath}${path.sep}`)) {
      return true;
    }
  }

  return false;
}

function pruneToKeep(rootDir, keepPaths, relativeDir = '') {
  for (const entry of readdirSync(rootDir)) {
    const entryRelativePath = relativeDir ? path.join(relativeDir, entry) : entry;
    const fullPath = path.join(rootDir, entry);

    if (!shouldKeepPath(entryRelativePath, keepPaths)) {
      rmSync(fullPath, { recursive: true, force: true });
      continue;
    }

    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      pruneToKeep(fullPath, keepPaths, entryRelativePath);
    }
  }
}

function pruneStagedNodeModules(nodeModulesRoot = STAGED_NODE_MODULES_ROOT) {
  if (!existsSync(nodeModulesRoot)) {
    return;
  }

  for (const entry of readdirSync(nodeModulesRoot)) {
    const packageRoot = path.join(nodeModulesRoot, entry);
    const stats = statSync(packageRoot);

    if (!stats.isDirectory()) {
      rmSync(packageRoot, { force: true });
      continue;
    }

    if (entry.startsWith('@')) {
      pruneScopedPackages(entry, packageRoot);
      continue;
    }

    prunePackage(entry, packageRoot);
  }
}

function pruneScopedPackages(scopeName, scopeRoot) {
  for (const entry of readdirSync(scopeRoot)) {
    const packageRoot = path.join(scopeRoot, entry);
    const stats = statSync(packageRoot);
    if (!stats.isDirectory()) {
      rmSync(packageRoot, { force: true });
      continue;
    }
    prunePackage(`${scopeName}/${entry}`, packageRoot);
  }

  if (readdirSync(scopeRoot).length === 0) {
    rmSync(scopeRoot, { recursive: true, force: true });
  }
}

function prunePackage(packageName, packageRoot) {
  const plan = FINAL_RUNTIME_PACKAGE_PLANS[packageName];
  if (!plan) {
    rmSync(packageRoot, { recursive: true, force: true });
    return;
  }

  keepOnly(packageRoot, plan);
}

function validateNoEmbeddedAgentExecutables() {
  const openAiRoot = path.join(STAGED_NODE_MODULES_ROOT, '@openai');
  const anthropicRoot = path.join(STAGED_NODE_MODULES_ROOT, '@anthropic-ai');
  const forbidden = [
    path.join(STAGED_NODE_MODULES_ROOT, '.bin', 'codex'),
    path.join(STAGED_NODE_MODULES_ROOT, '.bin', 'claude'),
    ...[
      'codex',
      'codex-darwin-arm64',
      'codex-darwin-x64',
      'codex-linux-arm64',
      'codex-linux-x64',
      'codex-win32-arm64',
      'codex-win32-x64',
    ].map((packageName) => path.join(openAiRoot, packageName)),
  ].filter((candidate) => existsSync(candidate));

  if (existsSync(anthropicRoot)) {
    forbidden.push(
      ...readdirSync(anthropicRoot)
        .filter((packageName) => packageName.startsWith('claude-agent-sdk-'))
        .map((packageName) => path.join(anthropicRoot, packageName)),
    );
  }

  if (forbidden.length) {
    throw new Error(
      `Refusing to archive embedded agent executables: ${forbidden.join(', ')}`,
    );
  }
}

function logStageSizeSummary() {
  const componentPaths = [
    'main.cjs',
    'node_modules',
  ];
  const totalSize = getDirectorySize(stageBackendRoot);

  console.log('Final staged backend size summary:');
  for (const relativePath of componentPaths) {
    console.log(`  ${relativePath}: ${formatSize(getDirectorySize(path.join(stageBackendRoot, relativePath)))}`);
  }
  console.log(`  total: ${formatSize(totalSize)}`);

  if (totalSize > STAGED_BACKEND_WARN_THRESHOLD_BYTES) {
    console.warn(
      `Warning: staged backend exceeds ${formatSize(STAGED_BACKEND_WARN_THRESHOLD_BYTES)} (${formatSize(totalSize)})`,
    );
  }
}

function validateNativeRuntimeArtifacts() {
  const requiredArtifacts = [...REQUIRED_NATIVE_RUNTIME_ARTIFACTS];
  const missingArtifacts = requiredArtifacts.filter(
    (artifact) =>
      !artifact.alternatives.some((artifactPath) => existsSync(artifactPath)),
  );
  if (missingArtifacts.length > 0) {
    throw new Error(
      [
        'Missing rebuilt native runtime artifacts in staged backend.',
        ...missingArtifacts.map(
          (artifact) =>
            `- ${artifact.label}: expected one of ${artifact.alternatives.join(', ')}`,
        ),
        'Run the Electron native rebuild step before archiving.',
      ].join('\n'),
    );
  }
}

function resolveModule(request) {
  return require.resolve(request, {
    paths: [electronAppRoot, repoRoot, __dirname],
  });
}

function getElectronExecutable() {
  return require(resolveModule('electron'));
}

function getBundledNodeExecutable() {
  const candidates = process.platform === 'win32'
    ? [path.join(stageBackendRoot, 'node', 'node.exe')]
    : [path.join(stageBackendRoot, 'node', 'bin', 'node')];

  return candidates.find((candidate) => existsSync(candidate)) || null;
}

function validateRuntimeLoad() {
  const script = [
    "const path = require('path');",
    "const fs = require('fs');",
    "const root = process.argv[1];",
    "const Database = require(path.join(root, 'node_modules', 'better-sqlite3'));",
    "const db = new Database(':memory:');",
    "db.prepare('select 1 as ok').get();",
    "db.close();",
    "require(path.join(root, 'node_modules', 'node-pty'));",
    // Catches a pruned-away platform directory or a binding that cannot link
    // its runtime libraries, which would otherwise only surface the first time
    // a user tried to dictate offline.
    ...(ONNXRUNTIME_TARGET_SUPPORTED
      ? ["require(path.join(root, 'node_modules', 'onnxruntime-node'));"]
      : []),
    // These external browser packages must survive final pruning too. Do not
    // download/launch Chromium here; exercise its registry and installer loader.
    "const assert = require('node:assert/strict');",
    "const { execFileSync } = require('node:child_process');",
    "const driverRoot = path.join(root, 'node_modules', 'patchright-core');",
    "assert.equal(typeof require(driverRoot).chromium.launch, 'function');",
    "assert.equal(typeof require(path.join(root, 'node_modules', 'patchright', 'test.js')).expect, 'function');",
    "for (const name of ['patchright', 'patchright-core']) for (const file of ['LICENSE', 'NOTICE']) fs.accessSync(path.join(root, 'node_modules', name, file));",
    "execFileSync(process.execPath, [path.join(driverRoot, 'cli.js'), '--version'], { timeout: 10000, stdio: 'pipe' });",
    // Resolve the managed binary directly, as the backend does, so FFMPEG_BIN
    // cannot make a missing packaged executable pass validation.
    "const ffmpegRoot = path.dirname(require.resolve(path.join(root, 'node_modules', 'ffmpeg-static', 'package.json')));",
    "const ffmpeg = path.join(ffmpegRoot, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');",
    "const ffmpegEnv = { ...process.env }; delete ffmpegEnv.FFREPORT;",
    "execFileSync(ffmpeg, ['-version'], { timeout: 10000, stdio: 'pipe', env: ffmpegEnv });",
  ].join('');
  const bundledNode = getBundledNodeExecutable();
  const executable = bundledNode || getElectronExecutable();
  const env = bundledNode
    ? process.env
    : { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const result = spawnSync(executable, ['-e', script, stageBackendRoot], {
    cwd: stageBackendRoot,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(
      [
        `Staged backend runtime smoke test failed with exit code ${result.status ?? 'unknown'}.`,
        result.stderr.trim(),
        result.stdout.trim(),
      ].filter(Boolean).join('\n'),
    );
  }

  console.log(`Validated staged native and browser runtimes with ${bundledNode ? 'bundled Node' : 'Electron-as-Node'}`);
}

/**
 * Desktop and SSH installers extract only regular files and directories
 * (apps/desktop/src/backend/archive.ts). tar would encode a symlink, device,
 * socket or a second name for the same inode as an entry those installers
 * reject, so refuse it here, where the offending path is still known.
 */
function validateArchivableTree(rootDir) {
  const seen = new Map();
  const problems = [];
  const pending = [rootDir];
  while (pending.length) {
    const directory = pending.pop();
    for (const name of readdirSync(directory)) {
      const entry = path.join(directory, name);
      const info = lstatSync(entry, { bigint: true });
      const relative = path.relative(rootDir, entry);
      if (info.isDirectory()) { pending.push(entry); continue; }
      if (!info.isFile()) { problems.push(`${relative} (${info.isSymbolicLink() ? 'symlink' : 'special file'})`); continue; }
      if (info.nlink > 1n) {
        const identity = `${info.dev}:${info.ino}`;
        const first = seen.get(identity);
        if (first) problems.push(`${relative} (hard link to ${first})`);
        else seen.set(identity, relative);
      }
    }
  }
  if (problems.length) {
    throw new Error(`Backend archives may contain only regular files and directories:\n  ${problems.sort().join('\n  ')}`);
  }
}

async function main() {
  if (!existsSync(stageBackendRoot)) {
    throw new Error(`Stage backend root is missing: ${stageBackendRoot}`);
  }

  if (!ONNXRUNTIME_TARGET_SUPPORTED) {
    console.warn(
      `Warning: onnxruntime-node publishes no addon for ${process.platform}/${process.arch}; this build's offline dictation will report itself unavailable.`,
    );
  }
  validateNativeRuntimeArtifacts();
  pruneStagedNodeModules();
  validateNoEmbeddedAgentExecutables();
  validateRuntimeLoad();
  validateArchivableTree(stageBackendRoot);
  if (process.env.ELEVENEX_RUNTIME_RELEASE_TAG) {
    if (process.platform === 'linux') {
      const { verifyLinuxCompatibility } = await import('./desktop-backend-compatibility.mjs');
      await verifyLinuxCompatibility(stageBackendRoot);
    }
    const { stageRuntimeComponents } = require('./desktop-runtime-components.cjs');
    await stageRuntimeComponents(stageBaseRoot, path.join(repoRoot, 'apps/backend/bundle'),
      process.env.ELEVENEX_RUNTIME_RELEASE_TAG, { onnx: ONNXRUNTIME_TARGET_SUPPORTED });
  }
  logStageSizeSummary();

  // GNU tar treats a drive-letter prefix in the archive name as a remote host.
  execFileSync('tar', ['-czf', path.basename(archivePath), 'backend'], {
    cwd: path.resolve(repoRoot, stageBaseRoot),
    stdio: 'inherit',
  });

  console.log(`Electron backend archive written to ${archivePath}`);
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

module.exports = { pruneStagedNodeModules, validateArchivableTree };
