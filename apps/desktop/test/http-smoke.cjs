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
            .map(([key, call]) => [key, key === 'sessionChatStream' ? call : async (...args) => call(...args)]));
        });
      `,
    },
  });
  await window.webContents.executeJavaScript(bundle.outputFiles[0].text + '\nwindow.smokeReady');
}

// The native smoke server exercises negotiation and credential isolation.
// Real admission and role enforcement are covered by the Nest integration tests.
function clientFixture(revision) {
  const tokens = new Map();
  return (req, res) => {
    if (process.argv.includes('--legacy-backend')) return false;
    const token = req.headers['x-elevenex-client-token'];
    if (req.url === '/api/desktop-client/sessions') {
      if (req.method === 'DELETE') {
        tokens.delete(token);
        res.writeHead(204).end();
      } else {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.once('end', () => {
          const principal = JSON.parse(body);
          const issued = require('node:crypto').randomBytes(32).toString('hex');
          tokens.set(issued, principal);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ version: 1, token: issued, expiresAt: Date.now() + 900000 }));
        });
      }
      return true;
    }
    if (req.url === '/api/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ backendSha: revision, clientSessions: 1 }));
      return true;
    }
    if (!req.url.startsWith('/api/client/v1/')) return false;
    const session = tokens.get(token);
    const path = req.url.slice('/api/client/v1/'.length);
    if (!session || session.scopeId !== req.headers['x-elevenex-client-scope'] ||
        req.headers.origin !== 'app://elevenex' || req.headers['x-elevenex-code-access'] ||
        (session.role === 'review' && path !== 'info' &&
         !path.startsWith('desktop-workspace/tasks/' + session.taskId + '/review/'))) {
      res.writeHead(403).end();
      return true;
    }
    req.url = '/api/' + path;
    return false;
  };
}

module.exports = { installHttpClient, clientFixture };
