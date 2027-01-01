import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, launch, state, tab, tabId } from '../../../../../preview/phone/viewers/viewer-trial';

const request = { kind: 'upload', id: crypto.randomUUID(), multiple: true };
const token = crypto.randomUUID();
const selected = { ...tab, url: 'http://localhost:3000/page?private=1', workflows: [request] };
const snapshot = { ...state, phoneChooser: 1, tabs: [selected] };
const target = { tabId, requestId: request.id, generation: 1, origin: 'http://localhost:3000' };
const button = '[data-focus="viewer-tab-' + tabId + '"]';
const picker = 'ex-phone-upload input[type=file]';
const share = '[data-focus=share-files]';

async function open(initial: object = snapshot) {
  const view = launch('browser?tabId=' + tabId, () => Response.json(initial));
  (await view.wait(button)).click();
  const socket = view.sockets[0]!;
  socket.show({ event: 'state', state: initial });
  await view.settle();
  return { ...view, socket };
}

async function prepare() {
  const view = await open();
  const { socket, wait, settle } = view;
  await vi.waitFor(() => expect(socket.sent).toEqual([{ method: 'chooser', id: 1, body: { ...target, part: { kind: 'check' } } }]));
  const ack = (id: number, kind: string) => socket.show({ id, result: { kind, token } });
  ack(1, 'check');
  const input = await wait(picker + ':enabled');
  const select = async (...files: File[]) => {
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    input.dispatchEvent(new Event('change'));
    await settle();
  };
  return { ...view, select, ack, input };
}

describe('phone file review', () => {
  afterEach(cleanup);

  it('keeps names and bytes local through selection and submits each part once after review', async () => {
    const { select, wait, root, socket, ack, host, settle } = await prepare();
    const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer');
    await select(new File(['ok'], 'two.txt'), new File([], 'empty.txt'));
    expect(root.textContent).toContain('Task #11');
    expect(root.textContent).toContain(target.origin);
    expect(root.textContent).not.toContain('private=1');
    expect(root.textContent).toContain('two.txt');
    expect(root.textContent).toContain('2 bytes');
    expect(root.textContent).toContain('0 bytes');
    expect(read).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(1);
    const send = await wait(share + ':enabled');
    send.click();
    send.click();
    expect(socket.sent[1]).toEqual({ id: 2, method: 'chooser', body: { ...target, token, part: { kind: 'verify' } } });
    ack(2, 'verify');
    await vi.waitFor(() => expect(socket.sent[2]).toEqual({ id: 3, method: 'chooser', body: { ...target, token, part: {
      kind: 'upload-start', files: [{ name: 'two.txt', size: 2 }, { name: 'empty.txt', size: 0 }],
    } } }));
    expect(read).not.toHaveBeenCalled();
    ack(3, 'upload-start');
    await vi.waitFor(() => expect(socket.sent[3]).toEqual({ id: 4, method: 'chooser',
      body: { ...target, token, part: { kind: 'upload-chunk', index: 0, offset: 0, data: 'b2s=' } } }));
    ack(4, 'upload-chunk');
    await vi.waitFor(() => expect(socket.sent[4]).toEqual({ id: 5, method: 'chooser',
      body: { ...target, token, part: { kind: 'upload-finish' } } }));
    const done = { ...snapshot, revision: 3, tabs: [{ ...selected, workflows: [] }] };
    socket.show({ event: 'state', state: done });
    await settle();
    ack(5, 'upload-finish');
    const confirmation = () => socket.sent.slice(5).find(item => item['method'] === 'state');
    await vi.waitFor(() => expect(confirmation()).toBeDefined());
    socket.show({ id: confirmation()!['id'], result: done });
    await settle();
    expect(root.textContent).toContain('Files shared with ' + target.origin);
    expect(host.sent).toEqual([]);
    expect(JSON.stringify([history.state, localStorage])).not.toContain('two.txt');
  });

  it('rejects unsafe and oversized selections and cancels without sending metadata', async () => {
    const { select, socket, root, wait } = await prepare();
    const large = new File([], 'large');
    Object.defineProperty(large, 'size', { value: 33554433 });
    for (const files of [[new File([], '../x')], [new File([], 'x\u202eexe')], [large], Array(17).fill(new File([], 'a'))]) {
      await select(...files);
      expect(root.querySelector('ex-phone-upload [role=alert]')).toBeTruthy();
      expect(root.querySelector(share + ':enabled')).toBeNull();
    }
    await select(new File(['private'], 'notes.txt'));
    (await wait('ex-phone-upload .ph-link')).click();
    expect(socket.sent.slice(1)).toEqual([{ method: 'command', id: 2, body: { kind: 'cancel-workflow', tabId, requestId: request.id } }]);
  });

  it.each(['navigation', 'replacement', 'control', 'hidden', 'takeover'])('stops during a file after %s', async reason => {
    const { socket, select, wait, ack, settle, root } = await prepare();
    await select(new File([new Uint8Array(49153)], 'two.bin'));
    (await wait(share + ':enabled')).click();
    ack(2, 'verify');
    await vi.waitFor(() => expect(socket.sent[2]).toBeDefined());
    ack(3, 'upload-start');
    await vi.waitFor(() => expect(socket.sent[3]).toBeDefined());
    if (reason === 'takeover') socket.close(4001);
    else if (reason === 'hidden') window.dispatchEvent(new Event('pagehide'));
    else socket.show({ event: 'state', state: { ...snapshot, revision: 2, tabs: [{ ...selected,
      url: reason === 'navigation' ? 'http://localhost:3000/next' : selected.url,
      workflows: reason === 'replacement' ? [{ ...request, id: crypto.randomUUID() }] : [request],
      driver: reason === 'control' ? 'agent' : 'you',
    }] } });
    ack(4, 'upload-chunk');
    await settle();
    expect(socket.sent.slice(4).some(m => /upload-|two.bin/.test(JSON.stringify(m)))).toBe(false);
    expect(root.textContent).not.toContain('Files shared');
    expect(root.textContent).not.toContain('two.bin');
  });

  it('keeps an explicit native picker on the same viewer through a short suspension', async () => {
    const { input, select, socket, viewer, wait } = await prepare();
    input.click();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(socket.readyState).toBe(WebSocket.OPEN);
    await select(new File(['local'], 'local.txt'));
    expect(socket.sent).toHaveLength(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(share + ':enabled');
    expect(socket.sent).toHaveLength(1);
    expect(viewer).toHaveBeenCalledOnce();
    hidden.mockRestore();
  });

  it('sends no names if the original input disappears while Files is open', async () => {
    const { select, wait, socket } = await prepare();
    await select(new File(['private'], 'secret.txt'));
    (await wait(share + ':enabled')).click();
    socket.show({ id: 2, failed: true });
    await wait('ex-phone-upload [role=alert]');
    expect(socket.sent).toHaveLength(2);
    expect(JSON.stringify(socket.sent)).not.toContain('secret.txt');
  });

  it('checks a replacement chooser once on return and discards the old picker selection', async () => {
    const { input, select, socket, viewer, settle, wait, root } = await prepare();
    input.click();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await select(new File(['private'], 'old.txt'));
    const next = { ...request, id: crypto.randomUUID() };
    socket.show({ event: 'state', state: { ...snapshot, revision: 2, tabs: [{ ...selected, generation: 2, workflows: [next] }] } });
    await settle();
    expect(input.isConnected).toBe(false);
    expect(socket.sent).toHaveLength(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(socket.sent.slice(1)).toEqual([{ method: 'chooser', id: 2, body: {
      ...target, generation: 2, requestId: next.id, part: { kind: 'check' },
    } }]);
    socket.show({ id: 2, result: { kind: 'check', token: crypto.randomUUID() } });
    await wait(picker + ':enabled');
    expect(root.textContent).not.toContain('old.txt');
    expect(root.querySelector(share + ':enabled')).toBeNull();
    expect(socket.sent).toHaveLength(2);
    expect(viewer).toHaveBeenCalledOnce();
  });

  it.each(['takeover', 'navigation', 'replacement'])('reports an unknown outcome after %s at finish', async reason => {
    const { select, socket, wait, ack, settle, root } = await prepare();
    await select(new File([], 'empty'));
    (await wait(share + ':enabled')).click();
    ack(2, 'verify');
    await vi.waitFor(() => expect(socket.sent[2]).toBeDefined());
    ack(3, 'upload-start');
    await vi.waitFor(() => expect(socket.sent[3]).toMatchObject({ body: { part: { kind: 'upload-finish' } } }));
    if (reason === 'takeover') socket.close(4001);
    else {
      socket.show({ event: 'state', state: { ...snapshot, revision: 3,
        tabs: [reason === 'navigation' ? tab : { ...selected, workflows: [{ ...request, id: crypto.randomUUID() }] }],
      } });
      ack(4, 'upload-finish');
    }
    await settle();
    expect(root.textContent).toContain('may have received');
    expect(root.textContent).not.toContain('Files shared');
  });

  it('drops a late native selection after the original tab is replaced, even if it returns before paint', async () => {
    const { select, socket, input, root } = await prepare();
    input.click();
    socket.show({ event: 'state', state: { ...snapshot, revision: 3, active: null } });
    socket.show({ event: 'state', state: { ...snapshot, revision: 4 } });
    await select(new File(['private'], 'old.txt'));
    expect(root.textContent).not.toContain('old.txt');
    expect(socket.sent.some(item => /upload-|old.txt/.test(JSON.stringify(item)))).toBe(false);
  });

  it('cancels the outstanding request mid-transfer and ignores the last chunk receipt', async () => {
    const { select, socket, wait, ack, settle } = await prepare();
    await select(new File([new Uint8Array(49153)], 'two.bin'));
    (await wait(share + ':enabled')).click();
    ack(2, 'verify');
    await vi.waitFor(() => expect(socket.sent[2]).toBeDefined());
    ack(3, 'upload-start');
    await vi.waitFor(() => expect(socket.sent[3]).toBeDefined());
    (await wait('ex-phone-upload .ph-link')).click();
    ack(4, 'upload-chunk');
    await settle();
    expect(socket.sent.slice(4)).toEqual([{ method: 'command', id: 5, body: { kind: 'cancel-workflow', tabId, requestId: request.id } }]);
  });

  it('fails closed on old hosts', async () => {
    const { socket, root } = await open({ ...snapshot, phoneChooser: undefined });
    expect(root.querySelector(picker)).toBeNull();
    expect(root.textContent).toContain('Use the desktop');
    expect(socket.sent).toEqual([]);
  });

  it('never enables a selection on an unexpected receipt', async () => {
    const { socket, wait, root } = await open();
    socket.show({ id: 1, result: { kind: 'check', token, path: 'untrusted' } });
    await wait(button);
    expect(root.querySelector(picker)).toBeNull();
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });
});
