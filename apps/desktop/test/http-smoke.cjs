const { createRequire } = require('node:module');
const { dirname } = require('node:path');
const renderer = createRequire(require.resolve('../../renderer/package.json'));
const { build } = createRequire(renderer.resolve('@angular/build/package.json'))('esbuild');

// Bundle the same framework-free client into the smoke harness only. Production
// exposes neither a test hook nor the HTTP API on the sandboxed preload.
async function installHttpClient(window) {
  const bundle = await build({
    bundle: true, write: false, platform: 'browser', format: 'iife',
    stdin: {
      resolveDir: dirname(renderer.resolve('./src/app/backend/http/api.ts')),
      contents: `
        import { createBackendApi } from './api';
        import { HttpClient } from './client';
        import { desktopTransport } from './desktop-transport';
        const client = new HttpClient(desktopTransport());
        const stop = window.elevenex.onBackendClientChanged(state => client.select(state.scope));
        addEventListener('pagehide', () => { stop(); client.dispose(); }, { once: true });
        window.smokeReady = window.elevenex.backendClientState().then(state => {
          client.select(state.scope);
          window.smokeApi = Object.fromEntries(Object.entries(createBackendApi(client))
            .map(([key, call]) => [key, async (...args) => call(...args)]));
        });
      `,
    },
  });
  await window.webContents.executeJavaScript(bundle.outputFiles[0].text + '\nwindow.smokeReady');
}

module.exports = { installHttpClient };
