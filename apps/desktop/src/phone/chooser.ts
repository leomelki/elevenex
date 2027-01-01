import { integer, keys, object, text } from '../backend-client/terminal-validation';
import { invalid } from './errors';
import { uuid } from './routes';

const limit = 32 * 1024 * 1024;

export interface ChooserReceipt {
  readonly kind: string;
  readonly token?: string;
}

/** Only an origin and the live browser identifiers cross this boundary.
 * Keep just the expected receipt while the request is in flight. */
export function chooserRequest(value: unknown): ChooserReceipt {
  const body = object(value), part = object(body['part']), kind = text(part['kind'], 16);
  const fields = ['tabId', 'generation', 'requestId', 'origin', 'part'];
  keys(body, kind === 'check' ? fields : [...fields, 'token']);
  uuid(body['tabId']);
  uuid(body['requestId']);
  integer(body['generation'], 1);
  const origin = text(body['origin'], 2048);
  if (!/^https?:\/\//.test(origin) || URL.parse(origin)?.origin !== origin) invalid();
  switch (kind) {
    case 'check':
      keys(part, ['kind']);
      return { kind };
    case 'upload-start': {
      keys(part, ['kind', 'files']);
      const files = part['files'];
      if (!Array.isArray(files) || !files.length || files.length > 16) invalid();
      let total = 0;
      for (const raw of files) {
        const file = object(raw);
        keys(file, ['name', 'size']);
        const name = text(file['name'], 200);
        if (!name.trim() || name === '.' || name === '..' || /[\\/:\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) invalid();
        total += integer(file['size'], 0, limit);
      }
      if (total > limit) invalid();
      break;
    }
    case 'upload-chunk': {
      keys(part, ['kind', 'index', 'offset', 'data']);
      integer(part['index'], 0, 15);
      const offset = integer(part['offset'], 0, limit);
      const data = text(part['data'], 65536), bytes = Buffer.from(data, 'base64');
      if (!bytes.length || bytes.toString('base64') !== data || offset + bytes.length > limit) invalid();
      break;
    }
    case 'verify':
    case 'upload-finish':
      keys(part, ['kind']);
      break;
    default: return invalid();
  }
  return { kind, token: uuid(body['token']) };
}

export function chooserReply(value: unknown, expected: ChooserReceipt): ChooserReceipt {
  const reply = object(value);
  keys(reply, ['kind', 'token']);
  const token = uuid(reply['token']);
  if (reply['kind'] !== expected.kind || expected.token && token !== expected.token) invalid();
  return { kind: expected.kind, token };
}
