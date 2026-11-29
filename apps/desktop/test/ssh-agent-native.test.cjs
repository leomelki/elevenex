const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { access, mkdtemp, readFile, rm, writeFile, copyFile, chmod } = require('node:fs/promises');
const { createServer } = require('node:net');
const { join } = require('node:path');
const { userInfo } = require('node:os');
const { promisify } = require('node:util');
const { spawnSsh } = require('../dist/remote/ssh');
const { sshFailure } = require('../dist/remote/failure');

/** An agent that lists one key and declines every signature, like a dismissed approval prompt. */
function decliningAgent(path, publicKey) {
  const blob = Buffer.from(publicKey.split(' ')[1], 'base64');
  const string = bytes => { const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length); return Buffer.concat([length, bytes]); };
  const frame = body => { const length = Buffer.alloc(4); length.writeUInt32BE(body.length); return Buffer.concat([length, body]); };
  const server = createServer(socket => {
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
        const type = pending[4]; pending = pending.subarray(4 + pending.readUInt32BE(0));
        // 11: list identities → 12 with one key; anything else (sign, extensions) → 5 failure.
        if (type === 11) { const count = Buffer.alloc(4); count.writeUInt32BE(1); socket.write(frame(Buffer.concat([Buffer.from([12]), count, string(blob), string(Buffer.from('fixture'))]))); }
        else socket.write(frame(Buffer.from([5])));
      }
    });
    socket.on('error', () => undefined);
  });
  return new Promise(resolve => server.listen(path, () => resolve(server)));
}

test('agent problems are explained as agent problems, not key or configuration errors', { timeout: 60000 }, async t => {
  if (process.platform === 'win32') return t.skip('POSIX SSH server fixture');
  try { await access('/usr/sbin/sshd'); } catch { return t.skip('The host has no sshd executable'); }
  const root = await mkdtemp('/tmp/ex-agent-native-');
  let server; let agent;
  t.after(async () => { server?.kill('SIGTERM'); await new Promise(resolve => agent ? agent.close(resolve) : resolve()); await rm(root, { recursive: true, force: true }); });
  const run = promisify(execFile);
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'host')]);
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'key')]);
  await copyFile(join(root, 'key.pub'), join(root, 'authorized_keys'));
  // An agent-only identity: 1Password's recommended config names the public key file.
  await copyFile(join(root, 'key.pub'), join(root, 'agent-only.pub')); await chmod(join(root, 'agent-only.pub'), 0o644);
  const port = await new Promise(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); }); });
  await writeFile(join(root, 'sshd'), `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${root}/host\nPidFile ${root}/pid\nAuthorizedKeysFile ${root}/authorized_keys\nStrictModes no\nUsePAM no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n`);
  server = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(root, 'sshd')], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    await new Promise((resolve, reject) => { let log = ''; server.stderr.on('data', bytes => { log += bytes; if (log.includes('listening')) resolve(); }); server.once('exit', () => reject(new Error(log))); });
  } catch (error) { return t.skip(`Non-root sshd unavailable: ${error.message.slice(0, 160)}`); }
  const connect = async agentPath => {
    await writeFile(join(root, 'config'), `Host fixture\n HostName 127.0.0.1\n Port ${port}\n User ${userInfo().username}\n IdentityFile ${root}/agent-only.pub\n IdentitiesOnly yes\n IdentityAgent ${agentPath}\n StrictHostKeyChecking no\n UserKnownHostsFile ${root}/known_hosts\n ControlPath none\n`);
    const ssh = await spawnSsh({ id: 'fixture', name: 'fixture', host: 'fixture', configFile: join(root, 'config') }, 'true', async () => null, false,
      AbortSignal.timeout(15000), require.resolve('../dist/remote/askpass-helper.js'));
    ssh.child.stdin.end(); await ssh.exited; await ssh.stop();
    return { code: ssh.child.exitCode, problem: sshFailure(ssh.diagnostics(), 'authentication').failure };
  };
  const missing = await connect(join(root, 'not-running.sock'));
  assert.equal(missing.code, 255);
  assert.match(missing.problem.message, /couldn’t reach your SSH agent/); assert.equal(missing.problem.action, 'authenticate');
  agent = await decliningAgent(join(root, 'declining.sock'), await readFile(join(root, 'key.pub'), 'utf8'));
  const declined = await connect(join(root, 'declining.sock'));
  assert.equal(declined.code, 255);
  assert.match(declined.problem.message, /agent declined to sign in/); assert.equal(declined.problem.action, 'authenticate');
});
