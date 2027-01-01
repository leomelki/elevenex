import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { WebSocketServer } = require('ws');
const { phoneAssets, secureHeaders } = require('./dist/phone/assets.js');
const token = () => randomBytes(32).toString('hex');
const terminal = {
  id: 1, terminalId: 1, generation: randomUUID(), title: 'Billing', taskId: 11,
  cwd: '/work/atlas', currentCwd: '/work/atlas', activity: null, command: null, status: 'idle',
  exitCode: null, canRerun: false, integration: 'active', services: [], agent: null, unread: false, alive: true,
};

function frame(header, text = '') {
  const json = Buffer.from(JSON.stringify(header)), length = Buffer.alloc(4);
  length.writeUInt32LE(json.length);
  return Buffer.concat([length, json, Buffer.from(text)]);
}

/** Only disposable gallery data crosses into the loopback host. */
export async function connectSamples({ fixture }) {
  const base = '/phone/preview-' + fixture.opens + '/api/desktop-workspace/';
  const samples = {};
  for (const path of ['projects', 'projects/1', 'tasks', 'leads', 'leads/11', 'leads/12',
    'threads?view=attention&limit=12', 'threads?view=running&limit=12', 'threads?view=all&limit=40',
    'tasks/11', 'tasks/11/git', 'tasks/11/sessions', 'tasks/11/sessions/101/chat']) {
    const reply = await fixture.fetch(base + path, { method: 'GET', cache: 'no-store', credentials: 'same-origin',
      redirect: 'error', headers: { 'X-Elevenex-Phone': '1' } });
    if (!reply.ok) throw new Error('Missing gallery data');
    samples[path] = await reply.json();
  }
  return samples;
}

/** Disposable loopback boundary for the release bundle. No credentials, real workspace or forwarding. */
export async function connectFixture(samples) {
  const directory = new URL('../../../desktop/phone/', import.meta.url);
  const index = await readFile(new URL('index.html', directory), 'utf8');
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const chatFeed = randomUUID();
  const state = { opens: 0, closes: 0, logouts: 0, launches: 0, streams: 0, viewers: 0, drawn: false,
    failLoad: true, failReceipt: false, stallOpen: false, cancelledOpens: 0, chatScope: null, leadScope: null,
    leadReads: [], holdLeads: null, leadEvents: 0, snapshot: { revision: 0, values: {} }, failures: [],
    disk: 'export const attempts = 3;', version: 1, saves: 0 };
  let launch, secret, scope, restored, leadChanged = false;
  const server = createServer((req, res) => {
    void handle(req, res).catch(issue => { state.failures.push(issue.message); res.destroy(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port, origin = 'http://' + host;
  const assets = await phoneAssets(directory, origin);
  const clean = req => req.headers.host === host && !req.headers.cookie && !req.headers.authorization &&
    req.headers['user-agent']?.endsWith(' ElevenexPhone/1 ElevenexConnect/1') &&
    !(secret && req.url.includes(secret)) && !(launch && req.url.includes(launch));
  async function handle(req, res) {
    secureHeaders(res);
    const { headers, method, url } = req;
    const reject = () => {
      state.failures.push(method + ' ' + (url === '/phone/device' ? 'device' : 'unexpected request') +
        (headers['x-elevenex-document'] === secret ? ' current' : ' unauthenticated'));
      res.writeHead(403).end();
    };
    if (!clean(req)) return reject();
    if (method === 'GET' && url === '/phone/') {
      if (!launch || headers['x-elevenex-launch'] !== launch || headers['x-elevenex-document']) return reject();
      launch = undefined;
      secret = token();
      restored = false;
      state.launches++;
      const nonce = randomBytes(18).toString('base64');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'self'; frame-ancestors 'none'; " +
          "form-action 'none'; manifest-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; " +
          "style-src 'self' 'nonce-" + nonce + "'; connect-src 'self' ws://" + host,
      });
      return res.end(index.replaceAll('__ELEVENEX_PHONE_NONCE__', nonce)
        .replace('</head>', '<meta name="elevenex-connect" content="' + secret + '"></head>'));
    }
    if (headers['x-elevenex-launch']) return reject();
    if (!url.startsWith('/phone/')) {
      if (method !== 'GET' || headers['x-elevenex-document'] || !/\.(?:js|css|svg|png|woff2|ttf|webmanifest)$/.test(url) ||
          !await assets(url, res)) return reject();
      return;
    }
    if (!secret || headers['x-elevenex-document'] !== secret || headers['x-elevenex-phone'] !== '1' || headers.referer ||
        (method !== 'GET' && (headers.origin !== origin || headers['content-type'] !== 'application/json'))) return reject();
    const json = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    const data = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 3 * 1024 * 1024) return reject();
      data.push(chunk);
    }
    const body = Buffer.concat(data).toString();
    if (body.includes(secret)) return reject();
    if (url === '/phone/device' && method === 'GET') {
      if (state.failLoad) { state.failLoad = false; return json({ revision: -1 }); }
      restored = true;
      return json(state.snapshot);
    }
    if (!restored) return reject();
    if (method === 'POST' && url === '/phone/device') {
      const { revision, values } = JSON.parse(body);
      if (revision !== state.snapshot.revision) return res.writeHead(409).end();
      const entries = Object.entries(values);
      if (entries.length > 128 || entries.some(([k, v]) => k.length > 1024 || typeof v !== 'string')) return reject();
      state.snapshot = { revision: revision + 1, values };
      if (state.failReceipt) { state.failReceipt = false; return json({ revision }); }
      return json({ revision: revision + 1 });
    }
    if (method === 'POST' && body === '{}') {
      if (url === '/phone/open') {
        if (state.stallOpen) {
          // Leave the authenticated request unanswered until the client cancels it.
          res.once('close', () => { state.cancelledOpens++; leadChanged = true; });
          return;
        }
        scope = 'lease-' + ++state.opens;
        return json({ machineId: 'studio', name: 'Studio Mac', scope: { id: scope, environment: { kind: 'remote', hostId: 'mac' } } });
      }
      if (url === '/phone/logout') { state.logouts++; return res.writeHead(204).end(); }
      if (/^\/phone\/lease-\d+\/close$/.test(url)) { state.closes++; return res.writeHead(204).end(); }
    }
    const code = '/phone/' + scope + '/api/code-workspaces/11';
    if (method === 'GET' && url === code) return json({ taskId: 11, identity: 'fixture', branch: 'fix/retries' });
    if (method === 'POST' && url.startsWith(code + '/')) {
      const request = JSON.parse(body);
      if (request.identity !== 'fixture') return reject();
      if (url === code + '/directory' && request.path === '/') return json({ entries: [{ type: 1, name: 'retry.ts' }], next: null });
      if (url === code + '/changes') return json({ sequence: 1, paths: [], reset: false });
      if (request.path !== '/retry.ts') return reject();
      if (url === code + '/stat') return json({ type: 1, size: Buffer.byteLength(state.disk) });
      const revision = String(state.version).repeat(64);
      if (url === code + '/read') return json({ revision, content: Buffer.from(state.disk).toString('base64') });
      if (url === code + '/write' && request.revision === revision) {
        state.saves++;
        state.disk = Buffer.from(request.content, 'base64').toString();
        return json({ revision: String(++state.version).repeat(64) });
      }
      return reject();
    }
    const prefix = '/phone/' + scope + '/api/desktop-workspace/';
    if (method !== 'GET' || !url.startsWith(prefix)) return reject();
    const resource = url.slice(prefix.length);
    const path = resource.startsWith('threads?') ? resource : resource.split('?')[0];
    if (path === 'leads') {
      state.leadScope = scope;
      state.leadReads.push({ scope, task: new URL(url, origin).searchParams.get('task') });
      if (state.holdLeads) await state.holdLeads;
    }
    if (path === 'tasks/11/terminals') return json({ terminals: [terminal], scripts: [], limit: 8, windowsBuild: null });
    if (path === 'events' || path === 'tasks/11/sessions/101/chat/events') {
      state.streams++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': live\n\n');
      if (path === 'events') {
        // Report work that changed during the outage. The client must refresh
        // lead ownership before the restored conversation can accept a send.
        if (leadChanged) {
          leadChanged = false;
          state.leadEvents++;
          res.write('id: preview:1\nevent: change\ndata: {"leads":[12],"activity":{"attention":2,"running":3,"projects":{}}}\n\n');
        }
      } else {
        state.chatScope = scope;
        // A resumed stream must advance past Last-Event-ID even for a full snapshot.
        const page = { ...samples['tasks/11/sessions/101/chat'], cursor: chatFeed + ':' + state.streams + ':0' };
        res.write('id: ' + page.cursor + '\nevent: chat\ndata: ' + JSON.stringify({ page, after: headers['last-event-id'] ?? null }) + '\n\n');
      }
      return;
    }
    if (Object.hasOwn(samples, path)) return json(samples[path]);
    return reject();
  }
  server.on('upgrade', (req, stream, head) => {
    if (!clean(req) || !secret || req.headers.origin !== origin || req.headers['x-elevenex-launch'] ||
        req.headers['sec-websocket-protocol'] !== 'elevenex.' + secret ||
        req.url !== '/phone/' + scope + '/api/desktop-workspace/tasks/11/terminals/1/view?after=0&generation=' + terminal.generation) {
      state.failures.push('Invalid viewer request');
      return stream.destroy();
    }
    sockets.handleUpgrade(req, stream, head, socket => {
      state.viewers++;
      socket.on('message', data => {
        if (JSON.parse(data.toString()).type === 'drawn') state.drawn = true;
      });
      socket.send(frame({ type: 'control', writable: true }));
      socket.send(frame({ type: 'row', row: terminal }));
      socket.send(frame({ type: 'output', at: 0, size: { rows: 16, cols: 40 }, commands: [], prompt: null },
        'pnpm test\r\n\r\n34 tests passed\r\n\r\n~/atlas $ '));
    });
  });
  return {
    origin, state,
    async open(page) {
      launch = token();
      await page.loadURL(origin + '/phone/', { extraHeaders: 'X-Elevenex-Launch: ' + launch + '\r\n' });
    },
    close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
