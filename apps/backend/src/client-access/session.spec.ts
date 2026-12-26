import { randomUUID } from 'node:crypto';
import { request, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createEdgeProxyServer } from '../proxy/edge-proxy.server.js';
import { createClientIngress } from './ingress.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DesktopClientSession } from '@elevenex/shared';
import {
  type INestApplication,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import { AppController } from '../app.controller.js';
import { AppService } from '../app.service.js';
import { ClientAccessModule } from './client-access.module.js';
import { markClientRequest } from './principal.js';
import { ClientSessions } from './session.service.js';

const workspace = {
  version: 1,
  role: 'workspace',
  scopeId: randomUUID(),
} as const;
const review = { ...workspace, role: 'review', taskId: 7 } as const;
const native = { 'X-Elevenex-Code-Access': 'a'.repeat(64) };
const path = '/api/desktop-client/sessions';
const tokenHeader = 'X-Elevenex-Client-Token';

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env });
  delete process.env.ELEVENEX_DESKTOP_SOCKET;
  process.env.ELEVENEX_CODE_ACCESS = native['X-Elevenex-Code-Access'];
});
afterEach(() => jest.restoreAllMocks());

describe('ClientSessions', () => {
  let sessions: ClientSessions;
  beforeEach(() => {
    jest.useFakeTimers();
    sessions = new ClientSessions();
  });
  afterEach(() => {
    sessions.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });

  it('expires active streams without further requests and rejects late reads', () => {
    const first = sessions.issue(workspace);
    const second = sessions.issue(workspace);
    expect(first.token).not.toBe(second.token);
    expect(first.expiresAt).toBe(Date.now() + 900_000);
    const signal = sessions.authenticate(first.token)?.signal;
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(900_000);
    expect(signal?.aborted).toBe(true);
    expect(sessions.authenticate(first.token)).toBeNull();

    const late = sessions.issue(review);
    const pending = sessions.authenticate(late.token)?.signal;
    jest.setSystemTime(late.expiresAt);
    expect(sessions.authenticate(late.token)).toBeNull();
    expect(pending?.aborted).toBe(true);
  });

  it('bounds live sessions, releases capacity on revoke and cancels all on shutdown', () => {
    const first = sessions.issue(workspace);
    const signal = sessions.authenticate(first.token)?.signal;
    for (let i = 1; i < 256; i++) sessions.issue(workspace);
    expect(() => sessions.issue(review)).toThrow(ServiceUnavailableException);
    expect(signal?.aborted).toBe(false);
    sessions.revoke(first.token);
    expect(signal?.aborted).toBe(true);
    const last = sessions.issue(review);
    const pending = sessions.authenticate(last.token)?.signal;
    sessions.onModuleDestroy();
    expect(pending?.aborted).toBe(true);
    expect(sessions.authenticate(last.token)).toBeNull();
    expect(() => sessions.issue(workspace)).toThrow(
      ServiceUnavailableException,
    );
  });
});

describe('native client session controls', () => {
  let app: INestApplication<Server>;
  let sessions: ClientSessions;
  let base: string;
  let nested: boolean;

  async function start(socket?: string) {
    const module = await Test.createTestingModule({
      imports: [ClientAccessModule],
      controllers: [AppController],
      providers: [{ provide: AppService, useValue: { gitSha: 'test' } }],
    }).compile();
    app = module.createNestApplication<INestApplication<Server>>();
    sessions = app.get(ClientSessions);
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    nested = false;
    app.use((req: Request, _res: Response, next: NextFunction) => {
      if (nested) {
        markClientRequest(req, {
          role: 'workspace',
          scopeId: workspace.scopeId,
          signal: new AbortController().signal,
          expiresAt: Date.now() + 1000,
        });
      }
      next();
    });
    if (socket) {
      await app.listen(socket);
      return;
    }
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  }
  afterEach(async () => {
    await app?.close();
  });

  function post(body: object, headers: Record<string, string> = native) {
    return fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }
  function remove(token: string, headers: Record<string, string> = native) {
    return fetch(base + path, {
      method: 'DELETE',
      headers: { ...headers, [tokenHeader]: token },
    });
  }
  async function info(headers: Record<string, string>) {
    const response = await fetch(base + '/api/info', { headers });
    return response.json() as Promise<unknown>;
  }

  it('authenticates, scopes and revokes across the managed HTTP edge', async () => {
    await start();
    const repoRoot = await mkdtemp(join(tmpdir(), 'ex-client-'));
    await writeFile(
      join(repoRoot, 'proxy.conf.json'),
      JSON.stringify({ '/api': { target: base } }),
    );
    const edge = createEdgeProxyServer({
      repoRoot,
      localHttpServer: app.getHttpServer(),
      clientIngress: createClientIngress(sessions),
    });
    try {
      edge.listen(0, '127.0.0.1');
      await once(edge, 'listening');
      const address = edge.address();
      if (!address || typeof address === 'string')
        throw new Error('No HTTP listener');
      const url = 'http://127.0.0.1:' + address.port;
      const discovery = await fetch(url + '/api/info', { headers: native });
      expect(await discovery.json()).toMatchObject({ clientSessions: 1 });
      const grant = await fetch(url + path, {
        method: 'POST',
        headers: { ...native, 'Content-Type': 'application/json' },
        body: JSON.stringify(workspace),
      });
      expect(grant.status).toBe(201);
      const { token } = (await grant.json()) as DesktopClientSession;
      const headers = {
        origin: 'app://elevenex',
        [tokenHeader]: token,
        'X-Elevenex-Client-Scope': workspace.scopeId,
      };
      const read = () => fetch(url + '/api/client/v1/info', { headers });
      expect(await (await read()).json()).toEqual({ backendSha: 'test' });
      expect((await fetch(url + '/api/info', { headers })).status).toBe(403);
      const revoked = await fetch(url + path, {
        method: 'DELETE',
        headers: { ...native, [tokenHeader]: token },
      });
      expect(revoked.status).toBe(204);
      expect((await read()).status).toBe(401);
    } finally {
      edge.closeAllConnections();
      edge.close();
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('keeps unmanaged engines inactive', async () => {
    delete process.env.ELEVENEX_CODE_ACCESS;
    await start();
    expect(sessions.enabled).toBe(false);
    expect(await info(native)).toEqual({ backendSha: 'test' });
    expect((await post(workspace)).status).toBe(404);
    expect((await remove('b'.repeat(64))).status).toBe(404);
  });

  it('advertises only to native callers and issues a revocable task-bound review session', async () => {
    await start();
    expect(await info({})).toEqual({ backendSha: 'test' });
    expect(await info(native)).toEqual({
      backendSha: 'test',
      clientSessions: 1,
    });
    const response = await post(review);
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const session = (await response.json()) as DesktopClientSession;
    expect(Object.keys(session).sort()).toEqual([
      'expiresAt',
      'token',
      'version',
    ]);
    expect(session.version).toBe(1);
    expect(session.token).toMatch(/^[a-f0-9]{64}$/);
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    const principal = sessions.authenticate(session.token);
    expect(principal?.signal).toBeInstanceOf(AbortSignal);
    expect(principal).toEqual({
      scopeId: review.scopeId,
      role: 'review',
      taskId: 7,
      expiresAt: session.expiresAt,
      signal: principal?.signal,
    });
    expect((await remove(session.token)).status).toBe(204);
    expect((await remove(session.token)).status).toBe(204);
    expect(principal?.signal.aborted).toBe(true);
    expect(sessions.authenticate(session.token)).toBeNull();
  });

  it('denies browser, unauthenticated and nested callers even on a trusted transport', async () => {
    await start();
    const { token } = sessions.issue(workspace);
    const rejected: Record<string, string>[] = [
      {},
      { ...native, Origin: 'app://elevenex' },
      { ...native, 'Sec-Fetch-Site': 'none' },
      { 'X-Elevenex-Code-Access': 'b'.repeat(64) },
    ];
    for (const headers of rejected) {
      expect(await info(headers)).toEqual({ backendSha: 'test' });
      expect((await post(workspace, headers)).status).toBe(403);
      expect((await remove(token, headers)).status).toBe(403);
    }
    nested = true;
    expect(await info(native)).toEqual({ backendSha: 'test' });
    expect((await post(workspace)).status).toBe(403);
    expect((await remove(token)).status).toBe(403);
    expect(sessions.authenticate(token)?.signal.aborted).toBe(false);
  });

  it('rejects unsupported fields, invalid scopes and role mismatches, and requires a token header for revocation', async () => {
    await start();
    for (const body of [
      { ...workspace, version: 2 },
      { ...workspace, role: 'admin' },
      { ...workspace, scopeId: 'invalid' },
      { ...workspace, taskId: 1 },
      { ...workspace, role: 'review' },
      { ...review, taskId: 0 },
      { ...review, taskId: Number.MAX_SAFE_INTEGER + 1 },
      { ...review, taskId: '1' },
      { ...review, taskId: 1.5 },
      { ...workspace, permissions: ['admin'] },
      { ...workspace, expiresAt: 1 },
    ])
      expect((await post(body)).status).toBe(400);
    const { token } = sessions.issue(workspace);
    expect(
      (await post(workspace, { ...native, [tokenHeader]: token })).status,
    ).toBe(400);
    expect((await remove('invalid')).status).toBe(400);
    expect(
      (await fetch(base + path, { method: 'DELETE', headers: native })).status,
    ).toBe(400);
    expect(
      (
        await fetch(base + path + '?token=invalid', {
          method: 'DELETE',
          headers: { ...native, [tokenHeader]: token },
        })
      ).status,
    ).toBe(403);
    expect(sessions.authenticate(token)?.signal.aborted).toBe(false);
  });

  it('allows native requests over the private socket without a local key', async () => {
    delete process.env.ELEVENEX_CODE_ACCESS;
    const socketPath =
      process.platform === 'win32'
        ? String.raw`\\.\pipe\elevenex-${randomUUID()}`
        : join(tmpdir(), randomUUID() + '.sock');
    process.env.ELEVENEX_DESKTOP_SOCKET = socketPath;
    await start(socketPath);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(workspace));
    });
    expect(status).toBe(201);
  });
});
