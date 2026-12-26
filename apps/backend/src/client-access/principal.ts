import type { IncomingMessage } from 'node:http';
import type { ClientPrincipal } from './session.service.js';

// Only the edge can attach this identity. A pooled socket may serve different
// principals, and headers can never confer native privileges.
const identity = Symbol('client principal');

export function markClientRequest(
  request: IncomingMessage,
  principal: ClientPrincipal,
): void {
  Object.defineProperty(request, identity, { value: principal });
}

export function isClientRequest(
  request: unknown,
): request is IncomingMessage & { [identity]: ClientPrincipal } {
  return (
    !!request && typeof request === 'object' && Object.hasOwn(request, identity)
  );
}

export function isWorkspaceClient(request: IncomingMessage): boolean {
  return isClientRequest(request) && request[identity].role === 'workspace';
}
