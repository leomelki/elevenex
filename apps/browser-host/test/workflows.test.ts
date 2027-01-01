import { jest, describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from './jest.js';
import type { BrowserContext, Page } from 'patchright-core';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserProfiles } from '../src/chrome/profiles.js';
import { TestTask, profiles } from './task.js';
import { Viewer } from '../src/viewer.js';
import { VideoHost } from '../src/chrome/video-host.js';

jest.setTimeout(90000);
describe('remote human browser workflows', () => {
  let root: string, previous: string | undefined, server: Server, url: string;
  const chunkSize = 48 * 1024, payload = Buffer.alloc(chunkSize * 2 + 11);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  let complete: (() => void) | undefined;
  let pool: BrowserProfiles, task: TestTask, context: BrowserContext, page: Page, tabId: string;
  const wait = async (condition: () => boolean) => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 25)); expect(condition()).toBe(true); };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'elevenex-workflows-')); previous = process.env['ELEVENEX_DATA_ROOT']; process.env['ELEVENEX_DATA_ROOT'] = root;
    server = createServer((req, res) => {
      if (req.url === '/held?private=value') {
        res.setHeader('Content-Disposition', 'attachment; filename="receipt.bin"');
        res.setHeader('Content-Type', 'application/octet-stream');
        complete = () => res.end(payload.subarray(1024));
        res.write(payload.subarray(0, 1024));
        return;
      }
      if (req.url === '/limit') {
        res.setHeader('Content-Disposition', 'attachment; filename="limit.bin"');
        res.setHeader('Content-Length', 32 * 1024 * 1024);
        const block = Buffer.alloc(1024 * 1024, 97);
        for (let i = 0; i < 32; i++) res.write(block);
        res.end();
        return;
      }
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
    const send = (body: object, method: string) => {
      const id = ++serial;
      viewer.receive(JSON.stringify({ id, method, body }));
      return () => replies.get(id);
    };
    return {
      send,
      async ask(body: object, method = 'chooser') {
        const reply = send(body, method);
        await wait(() => !!reply());
        return reply()!;
      },
      async close() { viewer.close(); await video.destroy(); },
    };
  }
  const inspect = { kind: 'inspect' };
  const read = (offset: number) => ({ kind: 'read', offset });
  const downloadTarget = () => ({ tabId, requestId: workflows()[0]!.id, generation: task.page(tabId).generation });
  const downloaded = () => workflows().some(item => item.kind === 'download' && item.status === 'ready');
  async function requestDownload() {
    const event = page.waitForEvent('download');
    await page.locator('#download').click();
    await wait(downloaded);
    await task.command({ kind: 'takeover', tabId });
    return event;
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
      expect((await viewer.ask({ ...downloadTarget(), part: inspect }, 'download')).failed).toBe(true);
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
  it('inspects only completed downloads and reads the reviewed bytes once in order, preserving desktop Save', async () => {
    const viewer = await phone(), source = url.replace('127.0.0.1', 'localhost');
    try {
      expect(task.state().phoneDownload).toBe(1);
      await page.goto(url);
      await page.locator('#download').evaluate((link, href) => link.setAttribute('href', href), source + '/held?private=value#hidden');
      await page.locator('#download').click();
      await wait(() => workflows().some(item => item.kind === 'download' && item.status === 'receiving'));
      await task.command({ kind: 'takeover', tabId });
      const target = downloadTarget();
      const ask = (part: object, extra = {}) => viewer.ask({ ...target, ...extra, part }, 'download');
      expect((await ask(inspect)).failed).toBe(true);
      complete!();
      await wait(downloaded);
      expect(workflows()).toEqual([{ id: target.requestId, kind: 'download', name: 'receipt.bin', status: 'ready' }]);
      for (const extra of [{ generation: target.generation - 1 }, { requestId: tabId }, { tabId: target.requestId }, { path: root }])
        expect((await ask(inspect, extra)).failed).toBe(true);
      expect((await ask(read(0), { token: tabId })).failed).toBe(true);
      const receipt = (await ask(inspect)).result!, token = receipt.token;
      expect(receipt).toEqual({ kind: 'inspect', token, origin: source, name: 'receipt.bin', size: payload.length });
      expect(JSON.stringify(task.state())).not.toContain(token);
      for (const extra of [{}, { token: tabId }, { token, path: root }, { token, generation: target.generation + 1 }])
        expect((await ask(read(0), extra)).failed).toBe(true);
      expect((await ask(read(chunkSize), { token })).failed).toBe(true);
      for (let offset = 0; offset < payload.length; offset += chunkSize) {
        const reply = ask(read(offset), { token });
        const duplicate = ask(read(offset), { token });
        expect((await reply).result).toEqual({ kind: 'read', token, offset, size: payload.length,
          data: payload.subarray(offset, offset + chunkSize).toString('base64') });
        expect((await duplicate).failed).toBe(true);
        expect((await ask(read(offset), { token })).failed).toBe(true);
      }
      expect((await ask(read(payload.length), { token })).failed).toBe(true);
      expect(downloaded()).toBe(true);
      expect((await viewer.ask({ tabId, requestId: target.requestId, transfer: { kind: 'download-read', offset: 7 } }, 'transfer')).result)
        .toEqual({ offset: 7, size: payload.length, data: payload.subarray(7, 7 + chunkSize).toString('base64') });
      await task.command({ kind: 'cancel-workflow', tabId, requestId: target.requestId });
      expect(workflows()).toEqual([]);
    } finally { await viewer.close(); await task.page(tabId).workflows.clear(); await page.goto(url); }
  });
  it('keeps a declined zero-byte download with unknown origin, and never carries authority to another viewer', async () => {
    const first = await phone();
    try {
      await page.locator('#download').evaluate(link => {
        link.setAttribute('href', 'data:application/octet-stream;base64,');
        link.setAttribute('download', 'empty.bin');
      });
      await page.locator('#download').click();
      await wait(downloaded);
      expect((await first.ask({ ...downloadTarget(), part: inspect }, 'download')).failed).toBe(true);
      await task.command({ kind: 'takeover', tabId });
      const target = downloadTarget();
      const token = (await first.ask({ ...target, part: inspect }, 'download')).result!.token;
      const other = await phone();
      try { expect((await other.ask({ ...target, token, part: read(0) }, 'download')).failed).toBe(true); }
      finally { await other.close(); }
      await first.close();
      expect(downloaded()).toBe(true);
      const next = await phone();
      try {
        const ask = (part: object, extra = {}) => next.ask({ ...target, ...extra, part }, 'download');
        expect((await ask(read(0), { token })).failed).toBe(true);
        const declined = (await ask(inspect)).result!.token;
        const receipt = (await ask(inspect)).result!, fresh = receipt.token;
        expect(receipt).toEqual({ kind: 'inspect', token: fresh, name: 'empty.bin', origin: null, size: 0 });
        expect((await ask(read(0), { token: declined })).failed).toBe(true);
        expect((await ask(read(0), { token: fresh })).result).toEqual({ kind: 'read', token: fresh, offset: 0, size: 0, data: '' });
        expect((await ask(read(0), { token: fresh })).failed).toBe(true);
        expect(downloaded()).toBe(true);
      } finally { await next.close(); }
    } finally { await first.close(); await task.page(tabId).workflows.clear(); await page.goto(url); }
  });
  it('invalidates pending reads on foreground or ownership loss, discard, navigation, expiry and file changes', async () => {
    const viewer = await phone();
    try {
      const download = await requestDownload();
      const ask = (part: object, extra = {}) => viewer.ask({ ...downloadTarget(), ...extra, part }, 'download');
      for (const change of ['takeover', 'hide', 'inactive', 'navigation', 'reload', 'expiry', 'rewrite', 'discard']) {
        if (change === 'discard') { await task.page(tabId).workflows.clear(); await requestDownload(); }
        const token = (await ask(inspect)).result!.token;
        const pending = ['takeover', 'hide', 'inactive', 'discard'].includes(change) ? ask(read(0), { token }) : undefined;
        if (change === 'takeover') await task.command({ kind: 'takeover', tabId });
        if (change === 'hide') {
          await task.layout(800, 600, true, false);
          expect((await ask(inspect)).failed).toBe(true);
          await task.layout(800, 600, true, true);
        }
        if (change === 'inactive') {
          const other = await task.create('you', null, '');
          try { expect((await ask(inspect)).failed).toBe(true); }
          finally { await task.command({ kind: 'close', tabId: other.id }); }
        }
        if (change === 'navigation') {
          await page.evaluate(() => { history.pushState(null, '', '/away'); history.replaceState(null, '', '/'); });
        }
        if (change === 'reload') { await page.reload(); await wait(() => task.page(tabId).ready); }
        if (change === 'rewrite') await writeFile(await download.path(), 'different text');
        if (change === 'discard') await task.command({ kind: 'cancel-workflow', tabId, requestId: downloadTarget().requestId });
        if (pending) expect((await pending).failed).toBe(true);
        if (change === 'discard') { expect(workflows()).toEqual([]); break; }
        const clock = change === 'expiry' ? jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 300001) : undefined;
        try { expect((await ask(read(0), { token })).failed).toBe(true); }
        finally { clock?.mockRestore(); }
        expect(downloaded()).toBe(true);
      }
    } finally { await viewer.close(); await task.page(tabId).workflows.clear(); }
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
  it('admits exactly 32 MiB for review without granting a read at the final offset', async () => {
    const viewer = await phone();
    try {
      await page.locator('#download').evaluate(link => link.setAttribute('href', '/limit'));
      await requestDownload();
      const target = downloadTarget();
      const receipt = (await viewer.ask({ ...target, part: inspect }, 'download')).result!, token = receipt.token;
      expect(receipt).toEqual({ kind: 'inspect', name: 'limit.bin', origin: url, size: 33554432, token });
      expect((await viewer.ask({ ...target, token, part: read(33521664) }, 'download')).failed).toBe(true);
    } finally { await viewer.close(); await task.page(tabId).workflows.clear(); await page.goto(url); }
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
  it('drops pending bytes on viewer release and removes the original file on tab teardown', async () => {
    const first = await phone();
    try {
      const path = await (await requestDownload()).path(), target = downloadTarget();
      const token = (await first.ask({ ...target, part: inspect }, 'download')).result!.token;
      const reply = first.send({ ...target, token, part: read(0) }, 'download');
      await first.close();
      const second = await phone();
      try {
        expect((await second.ask({ ...target, token, part: read(0) }, 'download')).failed).toBe(true);
        const fresh = (await second.ask({ ...target, part: inspect }, 'download')).result!.token;
        expect(reply()).toBeUndefined();
        const pending = second.ask({ ...target, token: fresh, part: read(0) }, 'download');
        await task.command({ kind: 'close', tabId });
        expect((await pending).failed).toBe(true);
        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally { await second.close(); }
    } finally { await first.close(); }
  });
});
