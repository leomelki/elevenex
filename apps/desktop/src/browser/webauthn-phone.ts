import type { BrowserWebAuthnOptions } from '@elevenex/shared';
import { spawn } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { dirname } from 'node:path';
import { record } from './validation';

export type PhoneProgress = { readonly qr: string } | { readonly status: 'connecting' | 'verify' };
export type PhoneResult = { readonly json: string } | { readonly name: string };
export type PhoneProvider = (
  request: BrowserWebAuthnOptions, signal: AbortSignal, progress: (event: PhoneProgress) => Promise<void>,
) => Promise<PhoneResult>;

// Check what crosses back into the remote browser. Only the credential response
// leaves main. A QR matrix or helper diagnostic must never become a response.
export function phoneCredential(request: BrowserWebAuthnOptions, value: unknown): string {
  const credential = record(value), response = record(credential['response']);
  const client = record(JSON.parse(Buffer.from(encoded(response['clientDataJSON']), 'base64url').toString('utf8')));
  const options = record(JSON.parse(request.optionsJson));
  const rp = request.operation === 'create' ? record(options['rp'])['id'] : options['rpId'];
  const auth = Buffer.from(encoded(response['authenticatorData']), 'base64url');
  const id = encoded(credential['rawId']);
  if (id !== credential['id'] || credential['type'] !== 'public-key' || client['origin'] !== request.origin ||
      client['type'] !== 'webauthn.' + request.operation || client['crossOrigin'] !== false ||
      client['challenge'] !== options['challenge'] || typeof rp !== 'string' || auth.length < 37 ||
      (auth[32]! & 5) !== 5 || !auth.subarray(0, 32).equals(createHash('sha256').update(rp).digest())) {
    throw new Error('Invalid phone response');
  }
  const common = { clientDataJSON: response['clientDataJSON'], authenticatorData: response['authenticatorData'] };
  const result = request.operation === 'create' ? {
    ...common, attestationObject: encoded(response['attestationObject']), transports: ['hybrid'],
    publicKeyAlgorithm: response['publicKeyAlgorithm'],
    publicKey: createPublicKey({ format: 'jwk', key: record(response['jwk']) }).export({ format: 'der', type: 'spki' }).toString('base64url'),
  } : {
    ...common, signature: encoded(response['signature']),
    userHandle: response['userHandle'] === null ? null : encoded(response['userHandle']),
  };
  return JSON.stringify({ id, rawId: id, type: 'public-key', authenticatorAttachment: 'cross-platform', clientExtensionResults: {}, response: result });
}

function encoded(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid phone data');
  return value;
}

/** One child per explicit phone choice. It inherits no terminal, receives a
 * single bounded request over stdin, and stops on parent EOF or cancellation. */
export function phoneProvider(executable: string): PhoneProvider {
  return async (request, signal, progress) => {
    signal.throwIfAborted();
    const input = JSON.stringify({ origin: request.origin, operation: request.operation, options: JSON.parse(request.optionsJson) });
    const child = spawn(executable, [], {
      cwd: dirname(executable), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      // Never pass agent credentials, debug flags or TLS overrides to the helper.
      env: { HOME: process.env['HOME'], LANG: process.env['LANG'], DBUS_SYSTEM_BUS_ADDRESS: process.env['DBUS_SYSTEM_BUS_ADDRESS'] },
    });
    const stop = () => {
      child.stdin.destroy();
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    };
    child.on('error', () => child.stdout.destroy());
    child.stdin.on('error', stop);
    signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 120000);
    try {
      child.stdin.write(input + '\n');
      child.stdout.setEncoding('utf8');
      let pending = '', total = 0;
      let stage: 'starting' | 'scanning' | 'connecting' | 'verify' = 'starting';
      for await (const chunk of child.stdout) {
        signal.throwIfAborted();
        if (typeof chunk !== 'string') break;
        total += chunk.length;
        if (total > 98304) break;
        pending += chunk;
        let end: number;
        while ((end = pending.indexOf('\n')) >= 0) {
          signal.throwIfAborted();
          const event = record(JSON.parse(pending.slice(0, end)));
          pending = pending.slice(end + 1);
          const qr = event['qr'], status = event['status'];
          if (typeof event['error'] === 'string') return { name: 'Phone' + event['error'] };
          if (stage === 'starting' && typeof qr === 'string' && /^[01]+$/.test(qr)) {
            const size = Math.sqrt(qr.length);
            if (size < 21 || size > 97 || size % 4 !== 1) throw new Error('Invalid QR size');
            stage = 'scanning';
            await progress({ qr });
          } else if ((status === 'connecting' || status === 'verify') && Object.keys(event).length === 1) {
            // Progress may repeat while the phone waits. A repeated status
            // must neither tear down the tunnel nor reset the sheet focus.
            if (stage === status) continue;
            if (stage !== (status === 'connecting' ? 'scanning' : 'connecting')) throw new Error('Unexpected phone progress');
            stage = status;
            await progress({ status });
          } else if (stage === 'verify' && event['response']) {
            return { json: phoneCredential(request, event['response']) };
          } else throw new Error('Unexpected phone event');
        }
      }
    } catch { /* No helper output or platform diagnostics leave the client. */ }
    finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      stop();
    }
    return { name: signal.aborted ? 'AbortError' : 'PhoneConnection' };
  };
}
