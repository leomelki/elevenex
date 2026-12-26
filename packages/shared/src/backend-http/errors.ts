import type { BackendClientError } from '../backend-client';

export class BackendRequestError extends Error {
  constructor(readonly detail: BackendClientError) {
    super(detail.message);
  }
}

export function invalidResponse(): BackendRequestError {
  return new BackendRequestError({
    code: 'invalid-response',
    message: 'Backend returned an incompatible response.',
  });
}
