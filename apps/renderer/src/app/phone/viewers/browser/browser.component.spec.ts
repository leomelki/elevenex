import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, jpeg, launch, state, tab, tabId, touch } from '../../../../../preview/phone/viewers/viewer-trial';
import { PhoneConnection } from '../../host/phone-connection';
import { BrowserSession } from './browser-session';

const tabButton = '[data-focus="viewer-tab-' + tabId + '"]';

async function connect(driver: 'you' | 'agent' = 'you') {
  const snapshot = { ...state, tabs: [{ ...tab, driver }] };
  const trial = launch('browser?tabId=' + tabId, () => Response.json(snapshot));
  const open = await trial.wait(tabButton);
  expect(trial.viewer).not.toHaveBeenCalled();
  open.click();
  const socket = trial.sockets[0]!;
  expect(socket.view).toEqual({ kind: 'browser' });
  socket.show({ event: 'state', state: snapshot });
  await trial.settle();
  return { ...trial, socket };
}

async function present() {
  const frame = { width: 300, height: 200, close: vi.fn() };
  vi.stubGlobal('createImageBitmap', vi.fn(async () => frame));
  const trial = await connect();
  const { socket } = trial;
  await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({
    id: 1, method: 'layout', body: { width: 300, height: 200, visible: true, interactive: true, sequence: 1 },
  }));
  expect(socket.sent[0]?.['body']).not.toHaveProperty('tabId');
  socket.show({ id: 1, result: state });
  await vi.waitFor(() => expect(socket.sent[1]).toEqual({ id: 2, method: 'frame', body: { tabId, after: 0 } }));
  socket.show(jpeg(3, 2));
  const canvas = await trial.wait('canvas.enabled');
  return { ...trial, frame, canvas };
}

describe('phone browser interaction', () => {
  afterEach(cleanup);

  it.each(['current', 'replaced', 'control lost'])('checks the live download after a hidden layout receipt (%s)', async outcome => {
    const request = { id: crypto.randomUUID(), kind: 'download', name: 'first.bin', status: 'ready' };
    const active = { ...tab, workflows: [request] };
    const snapshot = { ...state, phoneDownload: 1, tabs: [active] };
    const trial = launch('browser?tabId=' + tabId, () => Response.json(snapshot));
    vi.spyOn(trial.app.debugElement.injector.get(PhoneConnection), 'canSave').mockReturnValue(true);
    (await trial.wait(tabButton)).click();
    const socket = trial.sockets[0]!;
    socket.show({ event: 'state', state: snapshot });
    await trial.settle();
    expect(socket.sent).toEqual([expect.objectContaining({ method: 'layout', id: 1 })]);
    const browser = trial.app.debugElement.query(By.css('ex-phone-browser')).injector.get(BrowserSession);
    const link = browser.link()!;
    link.choosing(true, true);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    if (outcome !== 'current') {
      const next = { ...active, generation: 2, workflows: [{ ...request, id: crypto.randomUUID(), name: 'next.bin' }] };
      socket.show({ event: 'state', state: { ...snapshot, revision: 2, tabs: [next] } });
      await trial.settle();
      link.choosing(false);
      if (outcome === 'control lost') {
        socket.show({ event: 'state', state: { ...snapshot, revision: 3, tabs: [{ ...next, driver: 'agent' }] } });
      }
    }
    socket.show({ id: 1, result: snapshot });
    // Let the layout promise and its continuations finish in this hidden turn.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await trial.settle();
    const review = '[data-focus=review-download]:enabled';
    expect(trial.root.querySelector(review)).toBeNull();
    expect(socket.sent).toHaveLength(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await trial.settle();
    if (outcome === 'control lost') {
      expect(trial.root.querySelector('ex-phone-download')).toBeNull();
      expect(trial.root.textContent).toContain('The agent controls');
    } else {
      await trial.wait(review);
      expect(trial.root.querySelector('ex-phone-download')?.textContent).toContain(outcome === 'current' ? 'first.bin' : 'next.bin');
    }
    expect(socket.sent).toHaveLength(1);
    expect(trial.viewer).toHaveBeenCalledOnce();
  });

  it.each([undefined, 1])('keeps downloads passive outside Connect even with capability %s', async phoneDownload => {
    const file = { id: crypto.randomUUID(), kind: 'download', name: 'test.bin', status: 'ready' };
    const second = { ...file, id: crypto.randomUUID(), name: 'another.bin' };
    const snapshot = { ...state, phoneDownload, tabs: [{ ...tab, workflows: [file, second] }] };
    const trial = launch('browser?tabId=' + tabId, () => Response.json(snapshot));
    (await trial.wait(tabButton)).click();
    const socket = trial.sockets[0]!;
    socket.show({ event: 'state', state: snapshot });
    expect((await trial.wait('ex-phone-download')).textContent).toContain('Use Connect or the desktop');
    expect(trial.root.querySelector('[data-focus=review-download], ex-phone-save')).toBeNull();
    const switcher = Array.from(trial.root.querySelectorAll('ex-phone-download button'))
      .find(button => button.textContent.includes('Show other download'));
    expect(switcher).toBeInstanceOf(HTMLButtonElement);
    if (switcher instanceof HTMLButtonElement) switcher.click();
    await trial.settle();
    expect(trial.root.querySelector('ex-phone-download')?.textContent).toContain('another.bin');
    (await trial.wait('[data-focus=discard-download]')).click();
    await trial.wait('[data-focus=confirm-discard]');
    (await trial.wait('[data-focus=tabs]')).click();
    await trial.settle();
    expect(socket.sent).toEqual([]);
  });

  async function selectArea() {
    const trial = await present();
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(() => undefined);
    (await trial.wait('[data-focus=pick-region]:enabled')).click();
    const area = await trial.wait('.paper');
    touch(area, 'pointerdown', 70, 60);
    touch(area, 'pointermove', 190, 160);
    touch(area, 'pointerup', 190, 160);
    (await trial.wait('ex-phone-region .ph-button:enabled')).click();
    expect(encode).toHaveBeenCalledOnce();
    expect(encode.mock.calls[0]?.slice(1)).toEqual(['image/jpeg', .75]);
    const finish = (size = 200) => encode.mock.calls[0]![0](new Blob([new Uint8Array(size)], { type: 'image/jpeg' }));
    return { ...trial, finish };
  }

  it('only reviews the crop in the chosen task thread, without uploading or sending on navigation', async () => {
    const { socket, wait, root, finish, host, network } = await selectArea();
    finish();
    const thread = await wait('ex-phone-thread-choice .ph-line');
    expect(root.querySelectorAll('ex-phone-thread-choice .ph-line')).toHaveLength(2);
    expect(thread.textContent).toContain('#101');
    expect(socket.sent.some(item => ['command', 'input'].includes(String(item['method'])))).toBe(false);
    thread.click();
    (await wait('ex-phone-chat-incoming .ph-link')).click();
    await wait('ex-phone-chat:not([inert]) ex-phone-page:not([inert]) [data-focus=composer]');
    expect(location.pathname).toBe('/threads/11/101');
    expect(host.sent).toEqual([]);
    expect(network.mock.calls.some(([url]) => String(url).includes('attachments'))).toBe(false);
    expect(JSON.stringify([history.state, localStorage])).not.toMatch(/data:image|Browser selection|localhost:3000/);
  });

  it('uses only loaded same-task conversations on a legacy host and releases discarded context', async () => {
    const { wait, root, finish, host, settle } = await selectArea();
    host.threads.legacy = true;
    finish();
    (await wait('ex-phone-thread-choice .ph-line')).click();
    const add = await wait('ex-phone-chat-incoming .ph-button:enabled');
    add.click();
    add.click();
    (await wait('[aria-label="Add context"]')).click();
    const remove = await wait('[aria-label="Remove Browser selection.jpg"]');
    expect(root.querySelectorAll('.picked')).toHaveLength(1);
    remove.click();
    await settle();
    expect(root.querySelector('.picked')).toBeNull();
    expect(host.sent).toEqual([]);
  });

  it('rejects an oversized crop before opening the directory', async () => {
    const { finish, wait, host } = await selectArea();
    finish(750001);
    await wait('ex-phone-region [role=alert]');
    expect(host.threads.requests).toEqual([]);
  });

  it('cancels a superseded directory read and ignores a thread button after viewer replacement', async () => {
    const { socket, wait, finish, host, settle, root } = await selectArea();
    host.threads.hold = true;
    finish();
    const field = await wait('ex-phone-thread-choice input') as HTMLInputElement;
    await vi.waitFor(() => expect(host.threads.requests).toHaveLength(1));
    field.value = 'idempotency';
    field.dispatchEvent(new Event('input'));
    await vi.waitFor(() => expect(host.threads.cancelled).toBe(1));
    host.threads.release();
    const row = await wait('ex-phone-thread-choice .ph-line');
    expect(row.textContent).toContain('#201');
    socket.close(4001);
    row.click();
    await settle();
    expect(root.querySelector('ex-phone-chat')).toBeNull();
    expect(host.sent).toEqual([]);
  });

  it.each(['generation', 'tab', 'driver', 'request', 'disconnect', 'dismiss'])('drops late encoding after %s', async reason => {
    const { socket, wait, root, settle, finish, host } = await selectArea();
    if (reason === 'disconnect') socket.close();
    else if (reason === 'dismiss') (await wait('ex-phone-region .ph-link')).click();
    else socket.show({ event: 'state', state: { ...state, revision: 3,
      active: reason === 'tab' ? null : tab.id,
      tabs: [{ ...tab, generation: reason === 'generation' ? 2 : 1, driver: reason === 'driver' ? 'agent' : 'you' }],
      agentRequests: reason === 'request' ? [{ id: crypto.randomUUID(), tabId, sessionId: 101, message: 'Help',
        kind: 'element', status: 'pending' }] : [],
    } });
    finish();
    await settle();
    expect(root.querySelector('ex-phone-region')).toBeNull();
    expect(host.threads.requests).toEqual([]);
    expect(host.sent).toEqual([]);
  });

  it('carries one tab tap into its route, cancels the handshake and keeps Back and tab switches passive', async () => {
    const { wait, viewer, sockets, root, settle } = launch('browser', () => Response.json(state));
    (await wait(tabButton)).click();
    const cancel = await wait('ex-phone-browser .ph-empty button');
    expect(new URLSearchParams(location.search).get('tabId')).toBe(tabId);
    expect(viewer).toHaveBeenCalledOnce();
    cancel.click();
    await wait(tabButton);
    const socket = sockets[0]!;
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    socket.show({ event: 'state', state });
    await settle();
    expect(root.querySelector('canvas')).toBeNull();
    (await wait('[data-tab=desk]')).click();
    await wait('ex-phone-desk');
    (await wait('[data-tab=tools]')).click();
    await wait(tabButton);
    expect(viewer).toHaveBeenCalledOnce();
    expect(socket.sent).toEqual([]);
  });

  it('never applies an old confirmation to a replaced page or allows a hidden takeover', async () => {
    const { socket, wait, settle } = await connect('agent');
    (await wait('ex-phone-browser .ph-empty button')).click();
    const stale = await wait('[data-focus="confirm-tab"]');
    socket.show({ event: 'state', state: { ...state, revision: 2, tabs: [{ ...tab, driver: 'agent', displayEpoch: 2 }] } });
    stale.click();
    await settle();
    expect(socket.sent).toEqual([]);
    window.dispatchEvent(new Event('pagehide'));
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  it('discards a pending takeover when another viewer replaces the channel, even with identical tab state', async () => {
    const { socket, sockets, wait, settle, root } = await connect('agent');
    (await wait('ex-phone-browser .ph-empty button')).click();
    await wait('[data-focus="confirm-tab"]');
    socket.close(4001);
    (await wait(tabButton)).click();
    const fresh = sockets.at(-1)!;
    expect(fresh).not.toBe(socket);
    fresh.show({ event: 'state', state: { ...state, tabs: [{ ...tab, driver: 'agent' }] } });
    await settle();
    expect(root.querySelector('[data-focus="confirm-tab"]')).toBeNull();
    expect(root.textContent).toContain('The agent controls this tab');
    expect(fresh.sent).toEqual([]);
  });

  it('moves to a new tab on its exact route using the same viewer, with no second claim after takeover', async () => {
    const { socket, viewer, wait, settle } = await connect('agent');
    (await wait('[aria-label="Show tabs"]')).click();
    (await wait('[data-focus="new-tab"]')).click();
    expect(socket.sent).toEqual([{ method: 'command', id: 1, body: { kind: 'new-tab' } }]);
    const fresh = { ...tab, id: crypto.randomUUID(), title: '', url: '', ready: false, agentSessionId: null };
    const changed = { ...state, revision: 3, active: fresh.id, tabs: [{ ...tab, driver: 'agent' }, fresh] };
    socket.show({ id: 1, result: changed });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ id: 2, method: 'state' }));
    expect(new URLSearchParams(location.search).get('tabId')).toBe(fresh.id);
    socket.show({ id: 2, result: changed });
    await wait('[data-focus="browser-address"]');
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close(4001);
    await wait(tabButton);
    await settle();
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect(viewer).toHaveBeenCalledOnce();
  });

  it('returns control only on explicit confirmation and never sends an answer to a replaced request', async () => {
    const { socket, wait, root, settle } = await connect();
    const option = (text: string) => Array.from(root.querySelectorAll<HTMLButtonElement>('ex-phone-browser button'))
      .find(el => el.textContent.trim() === text);
    (await wait('[aria-label="Tab options"]')).click();
    await settle();
    option('Allow agent access')!.click();
    const allow = await wait('[data-focus="confirm-tab"]');
    expect(root.textContent).toContain('#101');
    expect(socket.sent.some(item => item['method'] === 'command')).toBe(false);
    allow.click();
    const command = socket.sent.find(item => item['method'] === 'command')!;
    expect(command['body']).toEqual({ kind: 'handoff', tabId, sessionId: 101 });
    socket.show({ id: command['id'], result: { ...state, tabs: [{ ...tab, driver: 'agent', generation: 2 }], revision: 2 } });
    await wait('ex-phone-browser .ph-empty button');
    const request = { id: crypto.randomUUID(), tabId, kind: 'action', sessionId: 101, message: 'Check checkout', status: 'pending' };
    const asked = { ...state, tabs: [{ ...tab, driver: 'needs', generation: 3 }], revision: 3, agentRequests: [request] };
    socket.show({ event: 'state', state: asked });
    await settle();
    const done = option('Done, return control')!;
    const next = { ...request, id: crypto.randomUUID() };
    socket.show({ event: 'state', state: { ...asked, revision: 4, agentRequests: [next] } });
    done.click();
    await settle();
    expect(socket.sent.filter(item => item['method'] === 'command')).toEqual([command]);
    option('Cancel request')!.click();
    expect(socket.sent.at(-1)?.['body']).toEqual({ kind: 'agent-request-cancel', requestId: next.id });
  });

  it('shows a retry for an undecodable JPEG, disposes late bitmaps and never sends input into either', async () => {
    let unblock!: (image: ImageBitmap) => void;
    const late = { width: 300, height: 200, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn()
      .mockRejectedValueOnce(new Error('Decode failed'))
      .mockImplementationOnce(() => new Promise<ImageBitmap>(resolve => unblock = resolve)));
    const { socket, wait, root, drawImage, settle } = await connect();
    await vi.waitFor(() => expect(socket.sent[0]?.['method']).toBe('layout'));
    socket.show({ id: 1, result: state });
    await vi.waitFor(() => expect(socket.sent[1]?.['method']).toBe('frame'));
    socket.show(jpeg(3, 2));
    const retry = await wait('ex-phone-browser-surface [role=status] button');
    expect(root.querySelector('canvas.enabled')).toBeNull();
    retry.click();
    await vi.waitFor(() => expect(socket.sent[2]?.['method']).toBe('layout'));
    socket.show({ id: 3, result: state });
    await vi.waitFor(() => expect(socket.sent[3]?.['method']).toBe('frame'));
    socket.show(jpeg(4, 4));
    await vi.waitFor(() => expect(unblock).toBeDefined());
    (await wait('[aria-label="Show tabs"]')).click();
    unblock(late as unknown as ImageBitmap);
    await settle();
    expect(late.close).toHaveBeenCalledOnce();
    expect(drawImage).not.toHaveBeenCalled();
    expect(socket.sent.some(item => item['method'] === 'input')).toBe(false);
  });

  it('does not open a stale tab, connect on mount, resize an agent tab or take it over on focus', async () => {
    const { socket, root, wait } = await connect('agent');
    const take = await wait('ex-phone-browser .ph-empty button');
    expect(root.textContent).toContain('The agent controls this tab');
    expect(root.querySelector('canvas')).toBeNull();
    take.focus(); take.click();
    expect(socket.sent).toEqual([]);
    (await wait('[data-focus="confirm-tab"]')).click();
    expect(socket.sent).toEqual([{ method: 'command', id: 1, body: { kind: 'takeover', tabId } }]);
    socket.show({ id: 1, result: { ...state, revision: 3 } });
    await vi.waitFor(() => expect(socket.sent[1]?.['method']).toBe('layout'));
  });

  it('reads one picture at a time, sends a bounded gesture in CSS pixels and cancels the waiter before hiding', async () => {
    const { socket, frame, drawImage, canvas, wait } = await present();
    expect(frame.close).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledOnce();
    expect(socket.sent[2]).toEqual({ id: 3, method: 'frame', body: { tabId, after: 3 } });
    touch(canvas, 'pointerdown', 130, 180);
    touch(canvas, 'pointerup', 130, 180);
    await vi.waitFor(() => expect(socket.sent[3]).toMatchObject({ id: 4, method: 'input', body: {
      tabId, generation: 1, input: { kind: 'batch', events: [
        { type: 'down', kind: 'pointer', x: 120, y: 160, button: 'left', buttons: 1 },
        { type: 'up', kind: 'pointer', x: 120, y: 160, button: 'left', buttons: 0 },
      ] },
    } }));
    socket.show({ id: 4, result: { generation: 1, revision: 1 } });
    (await wait('[aria-label="Show tabs"]')).click();
    await wait(tabButton);
    expect(socket.sent).toContainEqual({ id: 5, method: 'cancel', body: 3 });
    socket.show(jpeg(4, 3));
    expect(drawImage).toHaveBeenCalledOnce();
  });

  it('does not replay a failed input, ignores late state and leaves another viewer in control after 4001', async () => {
    const { socket, canvas, root, viewer, settle, wait } = await present();
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN' }));
    await vi.waitFor(() => expect(socket.sent[3]).toMatchObject({ method: 'input', body: { input: { kind: 'text', text: 'n' } } }));
    socket.show({ id: 4, failed: true });
    await wait('ex-phone-browser-surface [role=alert]');
    expect(socket.sent.filter(message => JSON.stringify(message).includes('"text":"n"'))).toHaveLength(1);
    socket.show({ event: 'state', state: { ...state, revision: 4, tabs: [{ ...tab, driver: 'agent', generation: 2 }] } });
    socket.show({ event: 'state', state });
    await settle();
    expect(root.textContent).toContain('The agent controls');
    socket.close(4001);
    await wait(tabButton);
    expect(root.textContent).toContain('Another viewer took over');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect(viewer).toHaveBeenCalledOnce();
  });

  it('stops input under pressure instead of buffering gestures or reopening automatically', async () => {
    const { socket, viewer, canvas, wait, root } = await present();
    socket.bufferedAmount = 256 * 1024;
    touch(canvas, 'pointerdown', 301, 127);
    touch(canvas, 'pointerup', 301, 127);
    await wait(tabButton);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect(socket.sent.some(item => item['method'] === 'input')).toBe(false);
    expect(root.textContent).toContain('fell behind');
    expect(viewer).toHaveBeenCalledOnce();
  });

  it('clears only a confirmed draft and never erases a newer edit or an interrupted submission', async () => {
    const { socket, wait, settle } = await present();
    (await wait('[data-focus="screen-keyboard"]')).click();
    const field = await wait('textarea') as HTMLTextAreaElement;
    const edit = async (value: string) => {
      field.value = value;
      field.dispatchEvent(new Event('input'));
      await settle();
    };
    const input = (n: number) => socket.sent.filter(item => item['method'] === 'input')[n];
    await edit('first');
    const type = await wait('[data-focus="screen-type"]:enabled');
    type.click(); type.click();
    await vi.waitFor(() => expect(input(0)?.['body']).toMatchObject({ input: { kind: 'text', text: 'first' } }));
    expect(input(1)).toBeUndefined();
    expect(field.value).toBe('first');
    await edit('a later edit');
    socket.show({ id: input(0)!['id'], result: { revision: 1, generation: 1 } });
    await wait('[data-focus="screen-type"]:enabled');
    expect(field.value).toBe('a later edit');
    type.click();
    await vi.waitFor(() => expect(input(1)).toBeDefined());
    socket.show({ id: input(1)!['id'], result: { revision: 1, generation: 1 } });
    await vi.waitFor(() => expect(field.value).toBe(''));
    await edit('check before retrying');
    type.click();
    await vi.waitFor(() => expect(input(2)).toBeDefined());
    socket.show({ id: input(2)!['id'], failed: true });
    await wait('ex-phone-browser-surface [role=alert]');
    expect(field.value).toBe('check before retrying');
  });

  it('closes on a wrong-task state and never dispatches unchecked browser commands', async () => {
    const { socket, root, wait } = await connect();
    socket.show({ event: 'state', state: { ...state, taskId: 12, revision: 9 } });
    await wait(tabButton);
    expect(root.textContent).toContain('unreadable');
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect(socket.sent).toEqual([]);
  });

  it('does not deliver input or frames after losing the document lease', async () => {
    const { socket, canvas, drawImage, root, settle } = await present();
    window.dispatchEvent(new Event('offline'));
    touch(canvas, 'pointerdown', 220, 32);
    touch(canvas, 'pointerup', 220, 32);
    socket.show(jpeg(4, 3));
    await settle();
    expect(root.querySelector('canvas')).toBeNull();
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(socket.sent.filter(message => message['method'] === 'input')).toEqual([]);
  });
});
