const { createWriteStream } = require('node:fs');
const { chmod, mkdtemp, rename, rm, stat } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { dirname, join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { createGunzip } = require('node:zlib');

async function download(url, destination, gzip) {
  for (const backoff of [1000, 3000, 0]) {
    const signal = AbortSignal.timeout(90_000);
    let response;
    try {
      response = await fetch(url, { signal });
      if (response.ok) {
        const streams = gzip ? [createGunzip()] : [];
        await pipeline(response.body, ...streams, createWriteStream(destination), { signal });
        return true;
      }
    } catch (error) {
      if (!backoff || !(signal.aborted || error instanceof TypeError || error.code === 'ECONNRESET')) throw error;
    }
    await response?.body?.cancel().catch(() => {});
    if (response?.status === 404 && !gzip) return false;
    const status = response?.status;
    // GitHub release assets can return 618 for a stale signed redirect. Request
    // a fresh redirect from the original URL on each retry.
    const transientStatus = [408, 429, 618].includes(status) || (status >= 500 && status < 600);
    if (!backoff || (status && !response.ok && !transientStatus)) {
      throw new Error(`FFmpeg asset ${url.pathname} returned HTTP ${status}`);
    }
    console.warn(`Retrying FFmpeg asset ${url.pathname}${status ? ` after HTTP ${status}` : ''}.`);
    url.searchParams.set('retry', String(Date.now()));
    await delay(backoff);
  }
}

async function installRuntimeFfmpeg(packageJson, env = process.env) {
  const requireRuntime = createRequire(packageJson);
  const manifest = requireRuntime.resolve('ffmpeg-static/package.json');
  const options = requireRuntime(manifest)['ffmpeg-static'];
  const platform = env.npm_config_platform || process.platform;
  const arch = env.npm_config_arch || process.arch;
  const executable = options['executable-base-name'];
  const binary = `${executable}${platform === 'win32' ? '.exe' : ''}`;
  const release = env[options['binary-release-tag-env-var']] || options['binary-release-tag'];
  const mirror = env[options['binaries-url-env-var']] || 'https://github.com/eugeneware/ffmpeg-static/releases/download';
  const moduleDirectory = dirname(manifest);
  const ffmpeg = join(moduleDirectory, binary);
  if ((await stat(ffmpeg).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  }))?.size > 0) return;

  const temporary = await mkdtemp(join(moduleDirectory, '.ffmpeg-download-'));
  try {
    const downloadAsset = (file, name, gzip = false) =>
      download(new URL(`${mirror}/${release}/${file}`), join(temporary, name), gzip);
    const assets = ['README', 'LICENSE'];
    const results = await Promise.allSettled([
      downloadAsset(`${executable}-${platform}-${arch}.gz`, binary, true),
      ...assets.map(ext => downloadAsset(`${platform}-${arch}.${ext}`, `${binary}.${ext}`)),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    for (const [index, ext] of assets.entries()) {
      if (results[index + 1].value) await rename(join(temporary, `${binary}.${ext}`), `${ffmpeg}.${ext}`);
    }
    await chmod(join(temporary, binary), 0o755);
    await rename(join(temporary, binary), ffmpeg);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (require.main === module) {
  installRuntimeFfmpeg(join(__dirname, '../apps/backend/package.json')).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { installRuntimeFfmpeg };
