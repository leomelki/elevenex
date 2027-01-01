import { jest, describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from './jest.js';
import type { BrowserContext, Page } from 'patchright-core';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserProfiles } from '../src/chrome/profiles.js';
import { TestTask, profiles } from './task.js';
import { Viewer } from '../src/viewer.js';
import { VideoHost } from '../src/chrome/video-host.js';

jest.setTimeout(90000);
describe('remote human browser workflows', () => {
  let root: string, previous: string | undefined, server: Server, url: string;
  let pool: BrowserProfiles, task: TestTask, context: BrowserContext, page: Page, tabId: string;
  const wait = async (condition: () => boolean) => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 25)); expect(condition()).toBe(true); };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'elevenex-workflows-')); previous = process.env['ELEVENEX_DATA_ROOT']; process.env['ELEVENEX_DATA_ROOT'] = root;
    server = createServer((req, res) => {
      if (req.url === '/download') { res.setHeader('Content-Disposition', 'attachment; filename="example.txt"'); res.end('download bytes'); return; }
      if (req.url === '/large') { res.setHeader('Content-Disposition', 'attachment; filename="large.txt"'); res.setHeader('Content-Length', 40 * 1024 * 1024); res.write(Buffer.alloc(1024)); return; }
      if (req.url === '/opaque') res.setHeader('Content-Security-Policy', 'sandbox allow-scripts');
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>Workflows</title><input type="file" id="file" multiple><a id="download" href="/download">Download</a><a id="large" href="/large">Large</a><button id="pointer" style="cursor:crosshair">Pointer</button>');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture');
    url = 'http://127.0.0.1:' + address.port;
    pool = profiles(); const acquire = pool.acquire.bind(pool);
    jest.spyOn(pool, 'acquire').mockImplementation(async (...args: Parameters<typeof acquire>) => { context = await acquire(...args); return context; });
    task = new TestTask(1, pool); const tab = await task.create('you', null, url); tabId = tab.id;
    page = context.pages().find(candidate => candidate.url() === url + '/')!;
    await task.layout(800, 600, true, true);
  });
  afterAll(async () => {
    await task?.destroy(); await pool?.close(); server?.closeAllConnections();
    await new Promise<void>(resolve => server?.close(() => resolve()));
    if (previous === undefined) delete process.env['ELEVENEX_DATA_ROOT']; else process.env['ELEVENEX_DATA_ROOT'] = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const workflows = () => task.page(tabId).snapshot().workflows ?? [];
  async function phone() {
    const video = new VideoHost();
    const replies = new Map<number, { failed?: boolean; result?: { token: string; kind: string } }>();
    const viewer = new Viewer(task, {
      text: message => { const reply = JSON.parse(message); if (reply.id) replies.set(reply.id, reply); },
      buffered: 0, end() {}, binary() {},
    }, video, async () => false);
    await task.layout(800, 600, true, true);
    let serial = 0;
    return {
      async ask(body: object) {
        const id = ++serial;
        viewer.receive(JSON.stringify({ id, method: 'chooser', body }));
        await wait(() => replies.has(id));
        return replies.get(id)!;
      },
      async close() { viewer.close(); await video.destroy(); },
    };
  }
  async function requestFile(embedded = false) {
    if (embedded) {
      await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<input type="file">';
        document.body.append(frame);
      });
      await page.frameLocator('iframe').locator('input').click();
    } else await page.locator('#file').click();
    await wait(() => workflows().some(item => item.kind === 'upload'));
    await task.command({ kind: 'takeover', tabId });
    return { tabId, requestId: workflows()[0]!.id, generation: task.page(tabId).generation, origin: url };
  }
  const check = { kind: 'check' }, start = { kind: 'upload-start', files: [{ name: 'test.txt', size: 2 }] };
  const chunk = { kind: 'upload-chunk', index: 0, offset: 0, data: 'b2s=' }, finish = { kind: 'upload-finish' } as const;
  it('only submits to the reviewed top-level input on the original viewer', async () => {
    const viewer = await phone();
    try {
      const target = await requestFile();
      for (const extra of [{ origin: 'https://other.invalid' }, { origin: url + '/' }, { selector: '#file' },
        { generation: target.generation - 1 }, { origin: url.replace('://', '://user:pw@') }]) {
        expect((await viewer.ask({ ...target, ...extra, part: check })).failed).toBe(true);
      }
      const token = (await viewer.ask({ ...target, part: check })).result!.token;
      const share = (part: object) => viewer.ask({ ...target, token, part });
      expect((await share({ kind: 'verify' })).result?.token).toBe(token);
      expect((await share({ ...start, files: [{ name: 'C:secret', size: 0 }] })).failed).toBe(true);
      for (const part of [start, chunk]) expect((await share(part)).result).toEqual({ kind: part.kind, token });
      await expect(task.page(tabId).workflows.transfer(target.requestId, finish)).rejects.toThrow();
      expect(await page.locator('#file').evaluate((input: HTMLInputElement) => input.files!.length)).toBe(0);
      expect((await share(finish)).result).toEqual({ kind: finish.kind, token });
      expect(await page.locator('#file').evaluate((input: HTMLInputElement) => input.files![0].text())).toBe('ok');
      expect((await share(finish)).failed).toBe(true);
    } finally { await viewer.close(); }
  });
  it('refuses embedded, navigated, replaced, interrupted and superseded phone submissions', async () => {
    for (const change of ['embedded', 'opaque', 'navigation', 'replacement', 'control', 'hidden', 'cancel', 'disconnect', 'inactive']) {
      const viewer = await phone();
      try {
        await page.goto(url + (change === 'opaque' ? '/opaque' : '/'));
        await wait(() => task.page(tabId).ready);
        const target = await requestFile(change === 'embedded');
        const receipt = await viewer.ask({ ...target, part: check });
        if (change === 'embedded' || change === 'opaque') { expect(receipt.failed).toBe(true); continue; }
        const token = receipt.result!.token;
        for (const part of [start, chunk]) expect((await viewer.ask({ ...target, token, part })).result?.token).toBe(token);
        if (change === 'navigation') await page.evaluate(() => history.pushState(null, '', '/other'));
        if (change === 'replacement') await page.locator('#file').evaluate(input => input.replaceWith(input.cloneNode()));
        if (change === 'control') await task.command({ kind: 'takeover', tabId });
        if (change === 'cancel') await task.command({ kind: 'cancel-workflow', tabId, requestId: target.requestId });
        if (change === 'hidden') { await task.layout(800, 600, false); await task.layout(800, 600, true); }
        if (change === 'inactive') {
          const other = await task.create('you', null, '');
          try { expect((await viewer.ask({ ...target, token, part: finish })).failed).toBe(true); }
          finally { await task.command({ kind: 'close', tabId: other.id }); }
        } else if (change === 'disconnect') {
          await viewer.close();
          const next = await phone();
          try { expect((await next.ask({ ...target, token, part: finish })).failed).toBe(true); }
          finally { await next.close(); }
        } else expect((await viewer.ask({ ...target, token, part: finish })).failed).toBe(true);
        expect(await page.locator('#file').evaluate((input: HTMLInputElement) => input.files!.length)).toBe(0);
      } finally {
        await viewer.close();
        await task.page(tabId).workflows.clear();
      }
    }
    await page.goto(url);
    await task.layout(800, 600, true);
  });
  it('adopts OAuth popups with opener, cookies, postMessage and close returning to the originating tab', async () => {
    await page.evaluate(url => { document.cookie = 'workflow=shared'; window.addEventListener('message', event => { document.title = event.data; }); window.open(url + '/popup'); }, url, undefined, false);
    await wait(() => task.tabs.size === 2 && task.active !== tabId);
    const popup = context.pages().find(candidate => candidate !== page && candidate.url() !== 'about:blank')!;
    expect(await popup.evaluate(() => !!window.opener && document.cookie.includes('workflow=shared'), undefined, undefined, false)).toBe(true);
    await popup.evaluate(() => { window.opener.postMessage('OAuth complete', location.origin); window.close(); }, undefined, undefined, false);
    await wait(() => task.tabs.size === 1 && task.active === tabId);
    expect(await page.title()).toBe('OAuth complete');
  });
  it('preserves prompt text only for the viewer and resolves exact pending dialogs', async () => {
    await page.evaluate(() => { setTimeout(() => { document.title = prompt('Private prompt', 'default') ?? 'cancelled'; }, 0); }, undefined, undefined, false);
    await wait(() => workflows().some(item => item.kind === 'dialog'));
    const request = workflows().find(item => item.kind === 'dialog')!;
    await task.command({ kind: 'dialog-response', tabId, requestId: request.id, accept: true, text: 'human response' });
    await wait(() => !workflows().length);
    expect(await page.title()).toBe('human response');
    await expect(task.command({ kind: 'dialog-response', tabId, requestId: request.id, accept: true, text: 'again' })).rejects.toThrow();
  });
  it('relays bounded multi-file input bytes and rejects stale requests after navigation', async () => {
    await page.locator('#file').click();
    await wait(() => workflows().some(item => item.kind === 'upload'));
    const request = workflows().find(item => item.kind === 'upload')!;
    const owner = task.page(tabId).workflows;
    await owner.transfer(request.id, { kind: 'upload-start', files: [{ name: 'hello.txt', size: 5 }, { name: 'empty.txt', size: 0 }] });
    await expect(owner.transfer(request.id, { kind: 'upload-chunk', index: 0, offset: 1, data: 'aGVsbG8=' })).rejects.toThrow();
    await owner.transfer(request.id, { kind: 'upload-chunk', index: 0, offset: 0, data: 'aGVsbG8=' });
    await owner.transfer(request.id, { kind: 'upload-finish' });
    expect(await page.locator('#file').evaluate(async (input: HTMLInputElement) => Promise.all([...input.files!].map(async file => [file.name, await file.text()])), undefined, undefined, false)).toEqual([['hello.txt', 'hello'], ['empty.txt', '']]);
    await page.locator('#file').click(); await wait(() => workflows().some(item => item.kind === 'upload'));
    const stale = workflows().find(item => item.kind === 'upload')!;
    await task.command({ kind: 'navigate', tabId, url: url + '/next' });
    await expect(owner.transfer(stale.id, { kind: 'upload-finish' })).rejects.toThrow();
  });
  it('relays downloads without exposing host paths, and cancels oversized responses', async () => {
    await page.locator('#download').click();
    await wait(() => workflows().some(item => item.kind === 'download' && item.status === 'ready'));
    const request = workflows().find(item => item.kind === 'download')!;
    expect(await task.page(tabId).workflows.transfer(request.id, { kind: 'download-read', offset: 0 })).toEqual({ offset: 0, size: 14, data: Buffer.from('download bytes').toString('base64') });
    await task.command({ kind: 'cancel-workflow', tabId, requestId: request.id });
    await page.locator('#large').click();
    await wait(() => workflows().length === 0);
  });
  it('relays CSS cursor keywords and keeps dialogs for the next viewer', async () => {
    await task.command({ kind: 'takeover', tabId }); await task.layout(800, 600, true, true);
    const rect = await page.locator('#pointer').boundingBox();
    await task.input(tabId, task.page(tabId).generation, { kind: 'pointer', type: 'move', x: rect!.x + 4, y: rect!.y + 4, button: 'none', buttons: 0, clicks: 0, modifiers: 0 });
    await wait(() => task.page(tabId).snapshot().cursor === 'crosshair');
    await page.evaluate(() => { setTimeout(() => confirm('leave viewer'), 0); }, undefined, undefined, false);
    await wait(() => workflows().some(item => item.kind === 'dialog'));
    task.viewerLeft();
    const dialog = workflows()[0]!;
    await task.command({ kind: 'dialog-response', tabId, requestId: dialog.id, accept: true, text: '' });
    await wait(() => workflows().length === 0);
  });
});
