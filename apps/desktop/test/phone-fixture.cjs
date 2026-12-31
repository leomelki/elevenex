const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes, sign, X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const https = require('node:https');
const net = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { WebSocket } = require('ws');
const { BackendClient } = require('../dist/backend-client/client');
const { readPhoneSettings } = require('../dist/phone/config');
const { startPhoneHost } = require('../dist/phone/server');

const loopback = '127.0.0.1';

// A one-run self-signed TLS fixture, following the fixed P-256 certificate
// layout used by Connect, with a v3 SAN for localhost and 127.0.0.1 by default. No
// machine trust store, saved private key or external certificate utility.
function certificate({ names = ['localhost'], addresses = [Buffer.from([127, 0, 0, 1])], until = '20991231235959Z' } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const block = (tag, ...items) => {
    const body = Buffer.concat(items), n = body.length;
    return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 129, n] : [tag, 130, n >> 8, n & 255]), body]);
  };
  const sequence = (...items) => block(48, ...items);
  const hex = value => Buffer.from(value, 'hex');
  const algorithm = hex('300a06082a8648ce3d040302');
  const name = hex('30143112301006035504030c096c6f63616c686f7374');
  const validity = sequence(Buffer.from('\x17\x0d200101000000Z\x18\x0f' + until));
  const sans = sequence(...names.map(item => block(130, Buffer.from(item))), ...addresses.map(ip => block(135, ip)));
  const subjectNames = block(163, sequence(sequence(hex('0603551d11'), block(4, sans))));
  const tbs = sequence(hex('a003020102021101'), randomBytes(16), algorithm, name, validity, name,
    publicKey.export({ type: 'spki', format: 'der' }), subjectNames);
  const signature = sign('sha256', tbs, privateKey);
  const der = sequence(tbs, algorithm, Buffer.from([3, signature.length + 1, 0]), signature);
  return { cert: new X509Certificate(der).toString(), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

async function freePort() {
  const probe = net.createServer();
  probe.listen(0, loopback);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function profile(t, options) {
  const folder = await mkdtemp(join(tmpdir(), 'elevenex-phone-'));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const { cert, key } = certificate(options);
  const address = { origin: 'https://' + loopback + ':' + await freePort(), certificate: join(folder, 'cert.pem'), privateKey: join(folder, 'key.pem') };
  const assets = join(folder, 'phone'), file = join(folder, 'phone-host.json');
  await mkdir(assets);
  await Promise.all([
    writeFile(address.certificate, cert), writeFile(address.privateKey, key, { mode: 0o600 }),
    writeFile(file, JSON.stringify(address)),
    writeFile(join(assets, 'index.html'), '<!doctype html><ex-phone ngCspNonce="__ELEVENEX_PHONE_NONCE__"></ex-phone>'),
    writeFile(join(assets, 'app.js'), 'void 0;'),
    writeFile(join(assets, 'manifest.webmanifest'), '{"name":"Elevenex"}'),
  ]);
  const settings = await readPhoneSettings(file);
  return { folder, address, assets, file, settings };
}

function handset({ settings: { origin, cert: ca, port } }) {
  const device = { cookie: '', scope: '' };
  function send(path, options = {}) {
    const { json, method = json === undefined ? 'GET' : 'POST', headers, signal } = options;
    const body = json !== undefined ? JSON.stringify(json) : options.body;
    const fields = {
      Host: new URL(origin).host, 'Sec-Fetch-Site': 'same-origin',
      ...(method !== 'GET' && method !== 'HEAD' ? { Origin: origin } : {}),
      ...(path.startsWith('/phone/') ? { 'X-Elevenex-Phone': '1' } : {}),
      ...(device.cookie ? { Cookie: device.cookie } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
      ...headers,
    };
    for (const [key, value] of Object.entries(fields)) if (value === undefined) delete fields[key];
    return new Promise((resolve, reject) => {
      const request = https.request({
        hostname: loopback, port, path, ca, method, headers: fields, agent: false,
        signal: signal ?? AbortSignal.timeout(20_000),
      }, resolve);
      request.on('error', reject);
      request.end(body);
    });
  }
  async function ask(path, options) {
    const response = await send(path, options);
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const json = body && response.headers['content-type']?.startsWith('application/json') ? JSON.parse(body) : undefined;
    return { status: response.statusCode, headers: response.headers, body, json };
  }
  async function pair(code, name = 'Test handset', options = {}) {
    const reply = await ask('/phone/pair', { json: { code, name }, ...options });
    if (reply.status === 204) device.cookie = reply.headers['set-cookie'][0].split(';')[0];
    return reply;
  }
  async function open() {
    const result = await ask('/phone/open', { json: {} });
    assert.equal(result.status, 200);
    device.scope = result.json.scope.id;
    return result.json;
  }
  const route = path => '/phone/' + device.scope + path;
  const call = (path, options) => ask(route(path), options);
  function socket(path, options = {}) {
    return new WebSocket(origin.replace('https:', 'wss:') + route(path), {
      ca, origin, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 5000,
      headers: { Cookie: device.cookie }, ...options,
    });
  }
  return { device, ask, send, pair, open, route, call, socket };
}

async function host(t, target, options = {}) {
  const setup = options.setup ?? await profile(t);
  const client = options.client ?? new BackendClient(() => ({ ...target }), () => {});
  client.attach(31);
  const scopeId = client.state(31).scope.id;
  const controller = new AbortController();
  const finished = [], confirmations = [];
  const phone = await startPhoneHost(setup.settings, setup.assets, {
    client, windowId: 31, scopeId, name: 'Isolated machine', taskFinished: id => finished.push(id),
    confirm(name, signal) { confirmations.push(name); return options.confirm?.(name, signal) ?? Promise.resolve(true); },
  }, controller.signal);
  t.after(async () => { await phone.stop(); client.dispose(); });
  const device = handset(setup);
  const enroll = async () => {
    assert.equal((await device.pair(phone.code)).status, 204);
    return device.open();
  };
  return { ...setup, ...device, phone, client, scopeId, controller, finished, confirmations, enroll };
}

module.exports = { profile, handset, host, loopback, certificate };
