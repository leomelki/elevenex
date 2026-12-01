const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');

async function addBytes(hash, path) {
  for await (const chunk of createReadStream(path)) hash.update(chunk);
}

// Archive timestamps and compression metadata can change between builds.
// The cache key follows installed paths, bytes and executable bits instead.
async function contentHash(root) {
  const hash = createHash('sha256');
  async function visit(relative) {
    const path = join(root, relative);
    for (const name of (await readdir(path)).sort()) {
      const child = relative ? `${relative}/${name}` : name;
      const info = await stat(join(root, child));
      hash.update(JSON.stringify([child, info.isDirectory(), info.isDirectory() ? 0 : info.size, Boolean(info.mode & 0o111)]));
      if (info.isDirectory()) await visit(child);
      else await addBytes(hash, join(root, child));
    }
  }
  await visit('');
  return hash.digest('hex');
}

async function stageRuntimeComponents(stage, bundle, tag, { onnx }) {
  const platform = { linux: 'linux', darwin: 'macos', win32: 'windows' }[process.platform];
  const target = `${platform}-${process.arch}`;
  const backend = join(stage, 'backend');
  const revision = (await readFile(join(backend, 'version'), 'utf8')).trim();
  if (!platform || !/^[a-f0-9]{40}$/.test(revision)
    || !new RegExp(`^runtime-(?:pr-[1-9]\\d*-)?${revision}$`).test(tag)) throw new Error('Invalid runtime component release tag');
  const modules = join(backend, 'node_modules');
  const components = {};
  const work = await mkdtemp(join(stage, '.components-'));
  try {
    const root = join(work, 'component');
    const archiveComponent = async component => {
      const name = `elevenex-${component}-${target}.tar.gz`;
      const result = spawnSync('tar', ['-czf', name, 'component'], {
        cwd: work, stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' },
      });
      if (result.status !== 0) throw result.error ?? new Error(`Could not archive ${component}`);
      const hash = createHash('sha256');
      await addBytes(hash, join(work, name));
      const sha256 = hash.digest('hex');
      components[component] = { key: await contentHash(root), sha256 };
      await rename(join(work, name), join(stage, name));
      await writeFile(join(stage, `${name}.sha256`), `${sha256}  ${name}\n`);
      await rm(root, { recursive: true, force: true });
    };

    await mkdir(root);
    const ffmpeg = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    await rename(join(modules, 'ffmpeg-static', ffmpeg), join(root, ffmpeg));
    for (const name of await readdir(join(modules, 'ffmpeg-static'))) {
      if (/^(?:LICEN[CS]E|NOTICE|ffmpeg\.(?:LICENSE|README))$/i.test(name))
        await copyFile(join(modules, 'ffmpeg-static', name), join(root, name));
    }
    await archiveComponent('ffmpeg');
    if (onnx) {
      await mkdir(join(root, 'node_modules'), { recursive: true });
      await copyFile(join(bundle, 'whisper.cjs'), join(root, 'whisper.cjs'));
      for (const pkg of ['onnxruntime-node', 'onnxruntime-common']) {
        await rename(join(modules, pkg), join(root, 'node_modules', pkg));
      }
      const node = join(backend, process.platform === 'win32' ? 'node/node.exe' : 'node/bin/node');
      const smoke = spawnSync(node, ['-e', 'if(typeof require(process.argv[1]).pipeline!=="function")process.exit(1)', join(root, 'whisper.cjs')], { stdio: 'inherit', timeout: 15000 });
      if (smoke.status !== 0) throw smoke.error ?? new Error('The standalone Whisper runtime failed to load');
      await archiveComponent('onnx');
    }
    await copyFile(join(bundle, 'runtime-component-installer.cjs'), join(backend, 'runtime-component-installer.cjs'));
    await writeFile(join(backend, 'runtime-components.json'), JSON.stringify({ target, tag, components }));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

module.exports = { stageRuntimeComponents, contentHash };
