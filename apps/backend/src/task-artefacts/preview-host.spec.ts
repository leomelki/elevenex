import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { HostedArtefactPreview, TaskArtefact } from '@elevenex/shared';
import { TasksService } from '../tasks/tasks.service.js';
import { TaskArtefactsController } from './task-artefacts.controller.js';
import { TaskArtefactsService } from './task-artefacts.service.js';
import { ArtefactPreviewHost } from './preview-host.js';

const artefact: TaskArtefact = {
  id: 'report', taskId: 7, revision: 3, format: 'html', bytes: 42, entry: true,
  title: 'Report', folder: [], parts: [], sessionId: 1, publishedAt: new Date(0).toISOString(),
};
const document = {
  artefact, content: '<!doctype html><h1>Entry</h1>', bundle: {
    entryPage: 'index.html', files: [
      { path: 'detail/page.html', base64: Buffer.from('<h1>Detail</h1>').toString('base64') },
      { path: 'detail/data.json', base64: Buffer.from('{"value":7}').toString('base64') },
    ],
  },
};

describe('hosted HTML publication', () => {
  const key = randomBytes(32).toString('hex');
  const read = jest.fn(() => document);
  const hasRevision = jest.fn(() => true);
  const route = '/tasks/7/artefacts/report/previews';
  let app: INestApplication, port: number;
  const previous = { ...process.env };

  beforeAll(async () => {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    Object.assign(process.env, {
      ELEVENEX_CODE_ACCESS: key, ELEVENEX_PREVIEW_DOMAIN: 'preview.example',
      ELEVENEX_WEB_ORIGIN: 'https://shell.example', ELEVENEX_PREVIEW_PORT: String(port),
    });
    const module = await Test.createTestingModule({
      controllers: [TaskArtefactsController],
      providers: [ArtefactPreviewHost, { provide: TasksService, useValue: { record: (id: number) => ({ id }) } },
        { provide: TaskArtefactsService, useValue: { read, hasRevision } }],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
    for (const name of ['ELEVENEX_CODE_ACCESS', 'ELEVENEX_PREVIEW_DOMAIN', 'ELEVENEX_WEB_ORIGIN', 'ELEVENEX_PREVIEW_PORT']) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });

  it('issues and revokes an exact revision across independent engine and preview listeners', async () => {
    const api = request(app.getHttpServer());
    const open = () => api.post('/desktop-workspace' + route);
    await open().expect(403);
    await open().set('origin', 'https://shell.example').set('x-elevenex-code-access', key).expect(403);
    await open().set('x-elevenex-code-access', key).query({ page: 'missing.html' }).expect(404);
    const reply = await open().set('x-elevenex-code-access', key).query({ revision: 3, page: 'detail/page.html' }).expect(201);
    const lease: HostedArtefactPreview = reply.body;
    expect(read).toHaveBeenLastCalledWith({ id: 'report', taskId: 7, revision: 3, page: 'detail/page.html' });
    const url = new URL(lease.payload.url);
    const publicHost = request(`http://127.0.0.1:${port}`);
    const get = (path: string) => publicHost.get(path).set('host', url.host);
    const page = await get(url.pathname).set('sec-fetch-site', 'cross-site').set('sec-fetch-dest', 'iframe')
      .expect('Content-Type', /text\/html/).expect(200);
    expect(page.text).toContain('<h1>Detail</h1>');
    expect(page.headers['content-security-policy']).toContain("connect-src 'self';");
    expect(page.headers['content-security-policy']).toContain('frame-ancestors https://shell.example ');
    await get('/detail/data.json').set('sec-fetch-site', 'same-origin').expect('Cache-Control', 'no-store').expect(200, { value: 7 });
    await get('/index.html').expect(200);
    await get('/api/desktop-workspace/tasks/7/artefacts').expect(404);
    await publicHost.get(url.pathname).set('host', 'preview.example').expect(404);
    await publicHost.post(url.pathname).set('host', url.host).expect(404);
    await get(url.pathname).set('sec-fetch-dest', 'document').expect(404);
    await get(url.pathname).set('sec-fetch-site', 'same-site').expect(404);
    hasRevision.mockReturnValueOnce(false);
    await get(url.pathname).expect(404);
    const close = '/desktop-workspace' + route + '/' + lease.leaseId;
    await api.delete(close).expect(403);
    await api.delete(close.replace('tasks/7', 'tasks/9')).set('x-elevenex-code-access', key).expect(204);
    await get(url.pathname).expect(200);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(lease.expiresAt);
    try { await get(url.pathname).expect(404); } finally { clock.mockRestore(); }
    await api.delete(close).set('x-elevenex-code-access', key).expect(204);
    await get(url.pathname).expect(404);
  });
});
