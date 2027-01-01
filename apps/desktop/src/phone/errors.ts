import { BackendRequestError } from '../backend-client/transport';

export class PhoneError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function invalid(): never {
  throw new PhoneError(400, 'invalid-request', 'Check the request and try again.');
}
export function forbidden(): never {
  throw new PhoneError(403, 'forbidden', 'This operation is not available here.');
}
export function stale(): never {
  throw new PhoneError(409, 'stale-scope', 'Open this machine again.');
}
export function unpaired(): never {
  throw new PhoneError(401, 'unpaired', 'Choose File → Pair Web Browser on the computer.');
}
export function busy(): never {
  throw new PhoneError(429, 'busy', 'Too many requests. Try again shortly.');
}
export function unavailable(): PhoneError {
  return new PhoneError(503, 'unavailable', 'The machine is unavailable. Check its state before trying again.');
}

/** No transport errors, credentials, exception text or arbitrary response headers. */
export function failure(error: unknown): PhoneError {
  if (error instanceof PhoneError) return error;
  if (error instanceof BackendRequestError && error.detail.code === 'http') {
    const { status, reason, message } = error.detail;
    if (status && status >= 400 && status < 600 && status !== 401)
      return new PhoneError(status, reason ?? 'refused', message);
  }
  return unavailable();
}
