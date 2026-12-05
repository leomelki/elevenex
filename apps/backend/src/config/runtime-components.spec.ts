import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeComponents } from './runtime-components.js';

test('joins FFmpeg preparation and only requests ONNX after explicit use', async () => {
  const root = await mkdtemp(join(tmpdir(), 'elevenex-components-'));
  const old = process.env.ELEVENEX_BACKEND_RUNTIME_ROOT;
  const components = new RuntimeComponents();
  process.env.ELEVENEX_BACKEND_RUNTIME_ROOT = root;
  try {
    const platform = { linux: 'linux', darwin: 'macos', win32: 'windows' }[process.platform];
    const target = `${platform}-${process.arch}`;
    const tag = `runtime-${'a'.repeat(40)}`;
    const identity = { key: 'b'.repeat(64), sha256: 'c'.repeat(64) };
    await writeFile(join(root, 'runtime-components.json'), JSON.stringify({
      tag, target, components: { ffmpeg: identity, onnx: identity },
    }));
    await writeFile(join(root, 'runtime-component-installer.cjs'), `
      exports.installRuntimeComponent = async (_cache, _offline, url) => {
        require('node:fs').appendFileSync(${JSON.stringify(join(root, 'requests'))}, url + '\\n');
        return url;
      };
    `);
    const ffmpeg = components.ensure('ffmpeg');
    expect(components.ensure('ffmpeg')).toBe(ffmpeg);
    await expect(ffmpeg).resolves.toMatch(/elevenex-ffmpeg-/);
    expect(await readFile(join(root, 'requests'), 'utf8')).not.toContain('elevenex-onnx-');
    await expect(components.ensure('onnx')).resolves.toMatch(/elevenex-onnx-/);
  } finally {
    await components.onModuleDestroy();
    if (old === undefined) delete process.env.ELEVENEX_BACKEND_RUNTIME_ROOT;
    else process.env.ELEVENEX_BACKEND_RUNTIME_ROOT = old;
    await rm(root, { recursive: true, force: true });
  }
});
