// How a desktop reaches an engine over a Windows named pipe: `connectPipe` is
// what `apps/desktop/src/remote/windows-pipe.ts` has to do instead of TLS.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { connect } from 'node:net';

/** Resolves once both sides have proved that they know the key. */
export function connectPipe(path, key) {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const mac = (who, a, b) => createHmac('sha256', key).update(who).update(a).update(b).digest();
    const fail = error => { socket.destroy(); reject(error ?? new Error('The engine did not greet back.')); };
    const theirs = randomBytes(32);
    let ours, heard = Buffer.alloc(0);
    socket.setTimeout(5000, () => fail(new Error('The engine did not greet in time.')));
    socket.once('error', fail).once('close', fail);
    socket.on('data', function greet(bytes) {
      heard = Buffer.concat([heard, bytes]);
      if (heard.length < 32) return;
      const proof = heard.subarray(0, 32);
      heard = heard.subarray(32);
      if (!ours) {
        ours = Buffer.from(proof);
        socket.write(Buffer.concat([theirs, mac('desktop', ours, theirs)]));
        return;
      }
      if (!timingSafeEqual(proof, mac('engine', ours, theirs))) return fail(new Error('Another program answers for the engine.'));
      socket.off('data', greet).off('error', fail).off('close', fail).setTimeout(0);
      if (heard.length) socket.unshift(heard);
      resolve(socket);
    });
  });
}

const { PIPE: path, KEY: key } = process.env;
async function get(resource, headers = {}) {
  const socket = await connectPipe(path, key);
  return new Promise((resolve, reject) => {
    request({ path: resource, headers: { host: 'engine', ...headers }, createConnection: () => socket }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk)).on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    }).once('error', reject).end();
  });
}

const proof = { 'x-elevenex-key': key };
assert.equal((await get('/api/info')).status, 200);
for (const resource of ['/api/desktop-workspace/projects', '/api/desktop-workspace/tasks']) {
  // Every request says who asks, however it came in.
  assert.equal((await get(resource)).status, 403);
  assert.equal((await get(resource, proof)).status, 200);
  assert.equal((await get(resource, { ...proof, origin: 'http://localhost' })).status, 403);
}
await assert.rejects(connectPipe(path, 'f'.repeat(64)));
console.log('greeted');
