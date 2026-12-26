import {
  ConflictException,
  Controller,
  Get,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import { createServer, get, type Server } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { sendDesktopChatStream } from '../desktop-workspace/desktop-chat-stream.js';
import { createHistoryCompression } from '../agent-runtime/history-compression.js';
import { once } from 'node:events';
import { DesktopWorkspaceController } from '../desktop-workspace/desktop-workspace.controller.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import {
  ClientErrorFilter,
  createClientIngress,
  isClientRequest,
} from './ingress.js';
import type { ClientPrincipal } from './session.service.js';

const origin = 'app://elevenex';
const token = 'a'.repeat(64);
const scopeId = 'c3e76403-9401-4f34-9296-855fce42f122';
const headers = {
  origin,
  'x-elevenex-client-token': token,
  'x-elevenex-client-scope': scopeId,
};
const chat = 'desktop-workspace/tasks/7/sessions/9/chat';

const history = {
  items: Array.from({ length: 2000 }, (_, id) => ({
    id,
    kind: 'tool',
    text: 'Reading packages/shared/src/file-' + id + '.ts',
  })),
};

@Controller()
class ProbeController {
  @Get(chat)
  history() {
    return history;
  }
  @Get('info')
  info(@Req() request: Request) {
    return {
      headers: request.headers,
      raw: request.rawHeaders,
      distinct: request.headersDistinct,
    };
  }
  @Get([
    chat + '/changes',
    'desktop-workspace/tasks/7/review/files',
    'desktop-workspace/tasks/7/review/file',
  ])
  review() {
    return { taskId: 7 };
  }
  @Post(chat)
  command() {
    throw new ConflictException({
      code: 'chat_configuring',
      message: 'private path',
    });
  }
  @Get(chat + '/events')
  stream(@Req() request: Request, @Res() response: Response) {
    const cursor = request.get('last-event-id') ?? 'first';
    const sample = request.query['sample'];
    return sendDesktopChatStream(response, (signal) => {
      async function* pages() {
        // Send the same text in one batch or many frames to expose the cost
        // of flushing each update independently. No production query changes.
        if (
          sample === 'batch' ||
          sample === 'incremental' ||
          sample === 'tiny'
        ) {
          const text =
            sample === 'tiny'
              ? 'a'.repeat(100)
              : history.items.map((row) => row.text + '\n').join('');
          const count = sample === 'batch' ? 1 : 100;
          const size = Math.ceil(text.length / count);
          const id = (n: number) => scopeId + ':' + n + ':0';
          for (let i = 0; i < count; i++) {
            const delta = text.slice(i * size, (i + 1) * size);
            yield {
              after: i ? id(i) : null,
              page: {
                taskId: 7,
                sessionId: 9,
                cursor: id(i + 1),
                reset: false,
                items: [],
                before: null,
                events: [{ type: 'delta' as const, id: 'tool', text: delta }],
              },
            };
          }
          return;
        }
        yield {
          after: null,
          page: {
            taskId: 7,
            sessionId: 9,
            cursor,
            reset: false,
            items: [],
            events: [],
            before: null,
          },
        };
        if (!signal.aborted) await once(signal, 'abort');
      }
      return Promise.resolve(pages());
    });
  }
}

describe('client ingress through Nest', () => {
  let app: NestExpressApplication;
  let edge: Server;
  let base: string;
  let principal: ClientPrincipal;
  let cancellation: AbortController;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ProbeController, DesktopWorkspaceController],
      providers: [NavigationEventsService],
    })
      .useMocker(() => ({}))
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.setGlobalPrefix('api');
    app.use(createHistoryCompression());
    app.enableCors((request, done) =>
      done(null, { origin: isClientRequest(request) ? false : '*' }),
    );
    app.useGlobalFilters(
      new ClientErrorFilter(app.get(HttpAdapterHost).httpAdapter),
    );
    await app.init();
    const navigation = app.get(NavigationEventsService);
    navigation.openApp('app', 7, 9);
    navigation.openTerminal('terminal', 7, 9);
    navigation.artefactChanged(7);
    const nest = app.getHttpServer();
    const ingress = createClientIngress({
      authenticate: (key) => (key === token ? principal : null),
    });
    edge = createServer((request, response) => {
      const dispatch = () => nest.emit('request', request, response);
      if (request.url?.startsWith('/api/client/'))
        ingress(request, response, dispatch);
      else dispatch();
    });
    edge.listen(0, '127.0.0.1');
    await once(edge, 'listening');
    const address = edge.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing test port');
    base = 'http://127.0.0.1:' + address.port + '/api/client/v1/';
  });
  beforeEach(() => {
    cancellation = new AbortController();
    principal = {
      role: 'workspace',
      scopeId,
      signal: cancellation.signal,
      expiresAt: Date.now() + 60000,
    };
  });
  afterAll(async () => {
    edge.closeAllConnections();
    edge.close();
    await app.close();
  });

  it('only forwards a browser identity even when native credentials are supplied', async () => {
    const reply = await fetch(base + 'info', {
      headers: {
        ...headers,
        authorization: 'private',
        cookie: 'private',
        'x-elevenex-code-access': 'private',
      },
    });
    expect(reply.headers.get('access-control-allow-origin')).toBe(origin);
    expect(await reply.json()).toEqual({
      headers: { origin },
      raw: ['origin', origin],
      distinct: { origin: [origin] },
    });
  });

  it('denies mismatched origin, credentials and scope', async () => {
    for (const extra of [
      { origin: 'null' },
      { 'x-elevenex-client-token': 'b'.repeat(64) },
      { 'x-elevenex-client-scope': 'stale' },
    ]) {
      const reply = await fetch(base + 'info', {
        headers: { ...headers, ...extra },
      });
      expect(reply.ok).toBe(false);
    }
    cancellation.abort();
    expect((await fetch(base + 'info', { headers })).status).toBe(401);
  });

  it('limits a detached review to its own task and changes', async () => {
    principal = { ...principal, role: 'review', taskId: 7 };
    for (const resource of [
      'info',
      chat + '/changes?turnId=x',
      'desktop-workspace/tasks/7/review/files',
      'desktop-workspace/tasks/7/review/file?path=src%2Findex.ts',
    ]) {
      expect((await fetch(base + resource, { headers })).status).toBe(200);
    }
    for (const resource of [
      'desktop-workspace/tasks/8/review/files',
      chat.replace('tasks/7', 'tasks/8') + '/changes',
      chat,
      chat + '/events',
      'desktop-workspace/revision',
    ]) {
      expect((await fetch(base + resource, { headers })).status).toBe(403);
    }
    expect((await fetch(base + chat, { headers, method: 'POST' })).status).toBe(
      403,
    );
  });

  it('only preflights known routes and client headers for the pinned origin', async () => {
    const options = (path: string, names: string) =>
      fetch(base + path, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'GET',
          'access-control-request-headers': names,
        },
      });
    const names = 'X-Elevenex-Client-Token, X-Elevenex-Client-Scope';
    const reply = await options('info', names);
    expect(reply.status).toBe(204);
    expect(reply.headers.get('access-control-allow-origin')).toBe(origin);
    expect((await options('info', 'X-Elevenex-Code-Access')).status).toBe(403);
    expect((await options('mcp', names)).status).toBe(404);
  });

  it('keeps authorized navigation hints without changing legacy browser access', async () => {
    const path = 'desktop-workspace/revision?after=0';
    const reply = await fetch(base + path, { headers });
    expect(await reply.json()).toMatchObject({
      appOpens: [{ runId: 'app' }],
      terminalOpens: [{ runId: 'terminal' }],
      artefactChanges: [{ taskId: 7 }],
    });
    const legacy = await fetch(new URL('/api/' + path, base), { headers });
    expect(await legacy.json()).not.toHaveProperty('appOpens');
    expect(legacy.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('bounds JSON and sanitizes parser and domain errors without changing legacy replies', async () => {
    const post = (body: string, type = 'application/json', url = base + chat) =>
      fetch(url, {
        method: 'POST',
        headers: { ...headers, 'content-type': type },
        body,
      });
    expect((await post('{}', 'text/plain')).status).toBe(415);
    expect((await post(' '.repeat(2 * 1024 * 1024 + 1))).status).toBe(413);
    const bad = await post('{"private path":oops}');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ message: 'Backend request failed.' });
    const conflict = await post('{}');
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      code: 'chat_configuring',
      message: 'Backend request failed.',
    });
    const legacy = await post(
      '{}',
      'application/json',
      new URL('/api/' + chat, base).href,
    );
    expect(await legacy.json()).toMatchObject({ message: 'private path' });
  });

  // Node's HTTP client preserves the encoded body, unlike Fetch. This
  // excludes HTTP headers, chunk framing and any SSH or TCP overhead.
  async function wireBody(path: string, encoding: 'gzip' | 'identity') {
    const response = await new Promise<import('node:http').IncomingMessage>(
      (resolve, reject) => {
        get(
          base + path,
          {
            headers: { ...headers, 'accept-encoding': encoding },
            signal: AbortSignal.timeout(10000),
          },
          resolve,
        ).once('error', reject);
      },
    );
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-encoding']).toBe(
      encoding === 'gzip' ? 'gzip' : undefined,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of response) {
      if (!Buffer.isBuffer(chunk)) throw new Error('Expected raw HTTP bytes');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  it.each(['history', 'batch', 'incremental', 'tiny'])(
    'preserves decoded bytes for the %s transfer fixture',
    async (sample) => {
      const path =
        sample === 'history' ? chat : chat + '/events?sample=' + sample;
      const plain = await wireBody(path, 'identity');
      const compressed = await wireBody(path, 'gzip');
      expect(gunzipSync(compressed).equals(plain)).toBe(true);
      if (sample === 'history') {
        expect(plain.toString()).toBe(JSON.stringify(history));
      } else {
        expect(plain.toString().match(/^event: chat$/gm)).toHaveLength(
          sample === 'batch' ? 1 : 100,
        );
      }
      if (sample !== 'tiny')
        expect(compressed.length).toBeLessThan(plain.length / 2);
      if (process.env.ELEVENEX_TRANSFER_REPORT === '1') {
        process.stdout.write(
          `transfer ${sample} identity=${plain.length} gzip=${compressed.length}\n`,
        );
      }
    },
  );

  it('leaves small JSON responses uncompressed', async () => {
    const small = await fetch(base + 'info', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    });
    expect(small.headers.has('content-encoding')).toBe(false);
    await small.body?.cancel();
  });

  it.each(['gzip', 'identity'])(
    'flushes live %s events before EOF and interrupts on revocation',
    async (encoding) => {
      const reply = await fetch(base + chat + '/events', {
        headers: {
          ...headers,
          'last-event-id': '42',
          'accept-encoding': encoding,
        },
        signal: AbortSignal.timeout(5000),
      });
      expect(reply.headers.get('content-encoding')).toBe(
        encoding === 'gzip' ? 'gzip' : null,
      );
      const reader = reply.body!.getReader();
      let data = '';
      while (!data.includes('}\n\n')) {
        const part = await reader.read();
        if (part.done) throw new Error('Stream closed before first page');
        data += new TextDecoder().decode(part.value);
      }
      expect(data).toContain(': connected\n\nid: 42\nevent: chat\ndata: ');
      cancellation.abort();
      await expect(reader.read()).rejects.toThrow();
    },
  );
});
