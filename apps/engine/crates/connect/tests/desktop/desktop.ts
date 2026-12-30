// Elevenex Connect as far as a server can tell, and an approved desktop with the
// desktop's own identity, directory and TLS. It does what its input says, one
// word a line, and prints what a person would read.
import { X509Certificate, createHash, verify } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import { directory } from '../../../../../desktop/src/connect/directory';
import { approveDevice, newIdentity, pairingCode } from '../../../../../desktop/src/connect/identity';
import { authenticate } from '../../../../../desktop/src/connect/relay';

interface Device { id: string; name: string; host: 'server' | null; grant: string | null; pending: boolean; online: boolean }
const account = 'github:123', token = 't'.repeat(43);
const desktop = newIdentity(), stranger = newIdentity();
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
      devices.push({ id: data.id, name: data.name, host: null, grant: null, pending: true, online: false });
      answer(200, { url: 'https://connect.elevenex.app/auth/start/' + 'l'.repeat(43) });
    } else if (path === 'claim') {
      if (createHash('sha256').update(data.verifier).digest('base64url') !== challenge) answer(403, {});
      else answer(200, ++claims < 2 ? { pending: true } : { token, account });
    } else if (request.headers.authorization !== 'Bearer ' + token || removed) answer(401, {});
    else if (path === 'devices') answer(200, listed());
    else if (path === 'revoke') { say('revoked ' + data.id); devices = devices.filter(device => device.id !== data.id); answer(200, {}); }
    else answer(404, {});
  });
});
const sockets = new WebSocketServer({ server: web });
const waiting = new Map<string, (socket: WebSocket) => void>();
sockets.on('connection', (socket, request) => {
  const [kind, name] = request.url!.slice('/v1/'.length).split('/');
  if (kind === 'accept') { waiting.get(name!)?.(socket); return; }
  watch = socket;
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
  switch (line) {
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
