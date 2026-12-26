import { createHash, generateKeyPairSync, randomBytes, sign, verify, X509Certificate } from 'node:crypto';
import { object, text } from '../remote/validation';

export interface Identity { readonly cert: string; readonly key: string; readonly id: string }
export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest();
export const fingerprint = (der: Buffer) => digest(der).toString('hex');
export const comparison = (id: string) => id.slice(0, 16).toUpperCase().match(/.{4}/g)?.join('-') ?? '';
export const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

// Node's TLS API requires an X.509 wrapper for a raw public key. Fixed DER
// profile only: v1, P-256, ECDSA-SHA256, CN=11x, no CA or hostname claims.
// Trust comes exclusively from pinning the whole certificate on both ends.
export function newIdentity(): Identity {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const sequence = (...items: Buffer[]) => {
    const body = Buffer.concat(items);
    const length = body.length;
    return Buffer.concat([Buffer.from(length < 128 ? [48, length] : length < 256 ? [48, 129, length] : [48, 130, length >> 8, length & 255]), body]);
  };
  const serial = Buffer.concat([Buffer.from([2, 17, 1]), randomBytes(16)]);
  const name = Buffer.from('300e310c300a06035504030c03313178', 'hex');
  const algorithm = Buffer.from('300a06082a8648ce3d040302', 'hex');
  const validity = sequence(Buffer.from('\x17\x0d200101000000Z\x18\x0f20991231235959Z'));
  const tbs = sequence(serial, algorithm, name, validity, name, publicKey.export({ type: 'spki', format: 'der' }));
  const signature = sign('sha256', tbs, privateKey);
  const der = sequence(tbs, algorithm, Buffer.from([3, signature.length + 1, 0]), signature);
  return { id: fingerprint(der), cert: new X509Certificate(der).toString(), key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

export function management(identity: Identity, account: string, operation: 'approve' | 'revoke', id: string) {
  const payload = JSON.stringify(['elevenex.connect.manage.v1', account, identity.id, operation, id]);
  return { id, cert: identity.cert, signature: sign('sha256', Buffer.from(payload), identity.key).toString('base64url') };
}

function statement(account: string, root: string, target: string): Buffer {
  return Buffer.from(JSON.stringify(['elevenex.connect.grant.v1', account, root, target]));
}

export function pairingCode(account: string, root: string, target: string): string {
  return comparison(fingerprint(statement(account, root, target)));
}

function chain(grant: string | null): unknown[] {
  if (grant === null) return [];
  const parsed: unknown = JSON.parse(Buffer.from(text(grant, 65536), 'base64url').toString('utf8'));
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > 64) throw new Error('Invalid membership proof');
  return parsed;
}

export function approveDevice(identity: Identity, account: string, root: string, grant: string | null, target: string): string {
  const signature = sign('sha256', statement(account, root, target), identity.key).toString('base64url');
  const entries = [...chain(grant), { cert: identity.cert, signature }];
  if (entries.length > 64) throw new Error('Too many approval levels');
  return Buffer.from(JSON.stringify(entries)).toString('base64url');
}

/** A directory entry cannot confer access. Each edge must lead back to the
 * locally confirmed root, even after the first computer has signed out. */
export function grantRoot(account: string, id: string, grant: string | null): string {
  const entries = chain(grant).map(value => {
    const entry = object(value, ['cert', 'signature']);
    if (typeof entry['cert'] !== 'string' || entry['cert'].length > 1024) throw new Error('Invalid device certificate');
    const cert = new X509Certificate(entry['cert']);
    if (cert.publicKey.asymmetricKeyType !== 'ec' || cert.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Invalid signer');
    return { cert, id: fingerprint(cert.raw), signature: Buffer.from(text(entry['signature'], 128), 'base64url') };
  });
  const root = entries[0]?.id ?? id;
  for (const [index, issuer] of entries.entries()) {
    const target = entries[index + 1]?.id ?? id;
    if (!verify('sha256', statement(account, root, target), issuer.cert.publicKey, issuer.signature)) throw new Error('Invalid device signature');
  }
  return root;
}
