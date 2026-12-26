import { Catch, HttpException, type ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { clientRoute, permits } from './policy.js';
import { isClientRequest, markClientRequest } from './principal.js';
import type { ClientSessions } from './session.service.js';

export { isClientRequest };

const origin = 'app://elevenex';
const allowedHeaders = [
  'content-type',
  'last-event-id',
  'x-elevenex-client-token',
  'x-elevenex-client-scope',
];
const conflicts = new Set([
  'active_tasks',
  'project_cleanup_failed',
  'branch-detached',
  'commit-changes-moved',
  'commit-conflicts',
  'commit-index-locked',
  'commit-message-failed',
  'commit-no-changes',
  'commit-rejected',
  'commit-saved-push-failed',
  'git-push-authentication',
  'git-push-behind',
  'git-push-failed',
  'git-pull-upstream',
  'git-pull-fetch',
  'git-pull-fast-forward',
  'chat_message_rejected',
  'chat_agent_stopped',
  'chat_agent_failed',
  'chat_configuring',
  'chat_action_in_progress',
]);

function reject(response: ServerResponse, status: number, code?: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ message: 'Backend request failed.', code }));
}

// Body parser errors can include the submitted JSON and occur before controller
// filters. Preserve Nest's normal handling outside this ingress.
@Catch()
export class ClientErrorFilter extends BaseExceptionFilter<unknown> {
  override catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    if (!isClientRequest(http.getRequest<unknown>()))
      return super.catch(error, host);
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const detail =
      status === 409 && error instanceof HttpException
        ? error.getResponse()
        : null;
    const code =
      detail && typeof detail === 'object' && 'code' in detail
        ? detail.code
        : null;
    reject(
      http.getResponse<ServerResponse>(),
      status,
      typeof code === 'string' && conflicts.has(code) ? code : undefined,
    );
  }
}

function cleanHeaders(request: IncomingMessage, stream: boolean): void {
  // Keep the browser origin even on a private Unix socket. Desktop authorization
  // explicitly excludes browser requests. Never forward cookies or native keys.
  const headers: Record<string, string> = { origin };
  for (const name of [
    'content-length',
    'content-type',
    ...(stream ? ['last-event-id'] : []),
  ]) {
    const value = request.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  // Permit the transport's fixed compression choice only for bounded reads.
  // SSE must deliver heartbeats immediately, even when a client asks for gzip.
  if (
    !stream &&
    request.method === 'GET' &&
    request.headers['accept-encoding'] === 'gzip'
  ) {
    headers['accept-encoding'] = 'gzip';
  }
  request.headers = headers;
  request.rawHeaders = Object.entries(headers).flat();
  request.headersDistinct = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, [value]]),
  );
}

export function createClientIngress(
  sessions: Pick<ClientSessions, 'authenticate'>,
) {
  return (
    request: IncomingMessage,
    response: ServerResponse,
    dispatch: () => void,
  ): void => {
    const { headers, method, url } = request;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Vary', 'Origin');
    if (headers.origin !== origin) return reject(response, 403);
    response.setHeader('Access-Control-Allow-Origin', origin);
    const preflight = method === 'OPTIONS';
    const verb = preflight ? headers['access-control-request-method'] : method;
    const route = url && verb && clientRoute(verb, url);
    if (!route) return reject(response, 404);

    // Node enforces the declared framing and Nest parses JSON. Reject streaming
    // and compressed uploads so neither can exceed the wire budget after parsing.
    const length = Number(headers['content-length'] ?? 0);
    if (
      headers['transfer-encoding'] ||
      headers['content-encoding'] ||
      headers.upgrade ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      ((preflight || method === 'GET') && length)
    )
      return reject(response, 400);
    if (length > 2 * 1024 * 1024) return reject(response, 413);
    if (
      length &&
      (request.headersDistinct['content-type']?.length !== 1 ||
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
          headers['content-type'] ?? '',
        ))
    )
      return reject(response, 415);

    if (preflight) {
      const names = headers['access-control-request-headers']
        ?.toLowerCase()
        .split(',');
      if (!names?.every((name) => allowedHeaders.includes(name.trim())))
        return reject(response, 403);
      response.writeHead(204, {
        'Access-Control-Allow-Methods': verb,
        'Access-Control-Allow-Headers': allowedHeaders.join(', '),
      });
      response.end();
      return;
    }

    const token = headers['x-elevenex-client-token'];
    const scope = headers['x-elevenex-client-scope'];
    const principal =
      typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)
        ? sessions.authenticate(token)
        : null;
    if (
      !principal ||
      principal.signal.aborted ||
      principal.expiresAt <= Date.now()
    )
      return reject(response, 401);
    if (
      typeof scope !== 'string' ||
      scope !== principal.scopeId ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(scope) ||
      !permits(principal, route)
    )
      return reject(response, 403);

    cleanHeaders(request, route.access === 'stream');
    markClientRequest(request, principal);
    request.url = url.replace('/api/client/v1/', '/api/');
    const interrupt = () => response.destroy();
    // ClientSessions owns the expiry timer. Expiry and explicit revocation
    // abort the same signal, including long polls and active SSE streams.
    principal.signal.addEventListener('abort', interrupt, { once: true });
    response.once('close', () =>
      principal.signal.removeEventListener('abort', interrupt),
    );
    dispatch();
  };
}
