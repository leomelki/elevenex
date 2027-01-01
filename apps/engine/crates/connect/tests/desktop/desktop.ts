// Elevenex Connect as far as a server can tell, and an approved desktop with the
// desktop's own identity, directory and TLS. It does what its input says, one
// word a line, and prints what a person would read.
import { X509Certificate, createHash, randomBytes, verify } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import { directory } from '../../../../../desktop/src/connect/directory';
import { approveDevice, comparison, newIdentity, pairingCode } from '../../../../../desktop/src/connect/identity';
import { authenticate } from '../../../../../desktop/src/connect/relay';

interface Device { id: string; name: string; host: 'server' | 'desktop' | null; grant: string | null; pending: boolean; online: boolean }
let account = 'github:123', bridge = 0, wrongHost = false, wrongViewer = false, first = false, badUrl = false;
const token = 't'.repeat(43);
const desktop = newIdentity(), stranger = newIdentity();
const ticket = process.env['PHONE_TEST_TICKET'];
const loginId = ticket ? randomBytes(32).toString('base64url') : 'l'.repeat(43);
let consent = !ticket, dials = 0;
let devices: Device[] = [{ id: desktop.id, name: 'Desktop', host: null, grant: null, pending: false, online: true }];
let challenge = '', claims = 0, watch: WebSocket | undefined, removed = false;
const say = (line: string) => console.log(line);
const listed = () => JSON.stringify({ account, devices });

const web = createServer((request, response) => {
  let body = '';
  request.on('data', part => { body += part; }).on('end', () => {
    const data = body ? JSON.parse(body) : {}, path = request.url!.slice('/v1/'.length);
    const answer = (status: number, value: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(typeof value === 'string' ? value : JSON.stringify(value));
    if (path === 'login') {
      challenge = data.challenge;
      account = data.provider + ':123';
      if (first) devices = [];
      devices.push({ id: data.id, name: data.name, host: null, grant: null, pending: !first, online: false });
      answer(200, { url: 'https://connect.elevenex.app/auth/start/' + loginId + (badUrl ? '?redirect' : '') });
    } else if (path === 'claim') {
      if (createHash('sha256').update(data.verifier).digest('base64url') !== challenge) answer(403, {});
      else if (!consent || ++claims < 2) answer(200, { pending: true });
      else { challenge = ''; answer(200, { token, account }); }
    } else if (request.headers.authorization !== 'Bearer ' + token || removed) answer(401, {});
    else if (path === 'devices') answer(200, listed());
    else if (path === 'approve' || path === 'revoke') {
      const cert = new X509Certificate(data.cert);
      const signer = createHash('sha256').update(cert.raw).digest('hex');
      const expected = JSON.stringify(['elevenex.connect.manage.v1', account, signer, path, data.id]);
      if (signer !== devices.find(d => d.id !== desktop.id)!.id ||
          !verify('sha256', Buffer.from(expected), cert.publicKey, Buffer.from(data.signature, 'base64url')))
        throw new Error('Bad management signature');
      if (path === 'approve') {
        const target = devices.find(d => d.id === data.id && d.pending)!;
        target.grant = data.grant;
        target.pending = false;
        directory(JSON.parse(listed()), signer);
      } else {
        say('revoked ' + data.id);
        // Keep the old directory for peer revocation, simulating rollback.
        if (signer === data.id) devices = devices.filter(device => device.id !== data.id);
      }
      answer(200, {});
    }
    else answer(404, {});
  });
});
const sockets = new WebSocketServer({ server: web });
const waiting = new Map<string, (socket: WebSocket) => void>();
sockets.on('connection', (socket, request) => {
  const [kind, name] = request.url!.slice('/v1/'.length).split('/');
  if (kind === 'dial') {
    if (name !== desktop.id || request.headers.authorization !== 'Bearer ' + token || !bridge)
      throw new Error('Unexpected dial');
    dials++;
    const peer = devices.find(device => device.id !== desktop.id)!;
    const stream = createWebSocketStream(socket);
    stream.on('error', () => socket.terminate());
    // authenticate keeps the signal for the entire tunnel lifetime. Bound the
    // handshake alone so a live workspace can outlast the five-second dial.
    const lifetime = new AbortController();
    const timer = setTimeout(() => lifetime.abort(), 5000);
    void authenticate(stream, true, wrongHost ? stranger : desktop, wrongViewer ? stranger.id : peer.id,
      lifetime.signal).then(tls => {
      if (tls.getProtocol() !== 'TLSv1.3') throw new Error('Wrong TLS version');
      const engine = connect(bridge, '127.0.0.1');
      if (ticket) engine.write(ticket);
      tls.on('close', () => engine.destroy());
      engine.on('error', () => tls.destroy()).on('close', () => tls.destroy());
      tls.pipe(engine).pipe(tls);
    }, () => socket.terminate()).finally(() => clearTimeout(timer));
    return;
  }
  if (kind === 'accept') { waiting.get(name!)?.(socket); return; }
  watch = socket;
  if (ticket) {
    if (kind !== 'watch' || request.headers.authorization !== 'Bearer ' + token) throw new Error('Unexpected watch');
    const timer = setInterval(() => socket.ping(), 15_000);
    socket.once('close', () => clearInterval(timer));
  }
  const nonce = 'n'.repeat(43);
  socket.on('message', data => {
    const { host, sequence, cert, signature } = JSON.parse(data.toString());
    const own = devices.find(device => device.id !== desktop.id)!;
    const expected = JSON.stringify(['elevenex.connect.host.v1', account, own.id, nonce, sequence, host]);
    if (!verify('sha256', Buffer.from(expected), new X509Certificate(cert).publicKey, Buffer.from(signature, 'base64url'))) throw new Error('Not signed by the server');
    own.host = host; own.online = true;
    socket.send(JSON.stringify({ kind: 'published', sequence }));
    say('published ' + host);
  });
  socket.send(JSON.stringify({ kind: 'hosting', nonce }));
});

/** Reach the server as `identity` and hear its answer to "hello". */
async function dial(identity: typeof desktop): Promise<void> {
  const ticket = createHash('sha256').update(String(Math.random())).digest('base64url'), server = devices.find(device => device.id !== desktop.id)!;
  const met = new Promise<WebSocket>(resolve => waiting.set(ticket, resolve));
  watch!.send(JSON.stringify({ kind: 'incoming', id: desktop.id, ticket }));
  const socket = await met;
  const stream = createWebSocketStream(socket);
  try {
    const tls = await authenticate(stream, false, identity, server.id, AbortSignal.timeout(5000));
    if (process.env['GREETING'] !== 'engine') tls.write('hello');
    // A server that refuses us ends the connection only after our side is done.
    const [heard] = await Promise.race([once(tls, 'data'), once(tls, 'close').then(() => ['refused'])]);
    // A bridge speaks first: one frame of news.
    say('heard ' + (process.env['GREETING'] === 'engine' && Buffer.isBuffer(heard) ? JSON.parse(heard.subarray(9).toString()).news : heard));
    tls.destroy();
  } catch { say('heard refused'); }
}

createInterface(process.stdin).on('close', () => process.exit(0)).on('line', async line => {
  const server = devices.find(device => device.id !== desktop.id);
  if (line.startsWith('bridge ')) {
    bridge = Number(line.slice(7));
    devices[0]!.host = 'desktop';
    say('ok');
    return;
  }
  switch (line) {
    case 'login':
      if (!server || !/^[\w-]{43}$/.test(challenge)) throw new Error('Missing login challenge');
      say(JSON.stringify({ loginId, code: comparison(server.id), id: server.id, desktop: desktop.id }));
      break;
    case 'consent': consent = true; say('ok'); break;
    case 'audit': say(JSON.stringify({ claimed: !challenge && claims === 2, dials })); break;
    case 'first': first = true; say('ok'); break;
    case 'bad url': badUrl = true; say('ok'); break;
    case 'wrong host': wrongHost = true; say('ok'); break;
    case 'wrong viewer': wrongHost = false; wrongViewer = true; say('ok'); break;
    case 'correct': wrongViewer = false; say('ok'); break;
    case 'unshare': devices[0]!.host = null; watch!.send(JSON.stringify({ kind: 'changed' })); break;
    case 'another':
      devices.push({ id: stranger.id, name: 'Another', pending: true, host: null, grant: null, online: false });
      say('ok'); break;
    case 'replace':
      devices[0]!.id = stranger.id;
      server!.grant = approveDevice(stranger, account, stranger.id, null, server!.id);
      say('ok'); break;
    // The person compares this code with the one on the server.
    case 'code': say('code ' + pairingCode(account, desktop.id, server!.id)); break;
    case 'approve':
      server!.grant = approveDevice(desktop, account, desktop.id, null, server!.id); server!.pending = false;
      directory(JSON.parse(listed()), desktop.id, { account, root: desktop.id });
      break;
    case 'forge': server!.grant = approveDevice(stranger, account, desktop.id, null, server!.id); server!.pending = false; break;
    case 'dial': await dial(desktop); break;
    case 'dial as another': await dial(stranger); break;
    case 'remove': removed = true; watch!.send(JSON.stringify({ kind: 'changed' })); break;
  }
});
web.listen(0, '127.0.0.1', () => say('port ' + (web.address() as { port: number }).port));
