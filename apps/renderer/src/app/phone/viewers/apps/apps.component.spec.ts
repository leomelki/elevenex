import { afterEach, describe, expect, it, vi } from 'vitest';
import { appPacket, cleanup, launch, run, runId, touch } from '../../../../../preview/phone/viewers/viewer-trial';
import { H264Decoder } from '../../../media/h264-decoder';
import { printed } from './app-output.component';
import { runsFor } from './apps.component';

const route = 'apps?runId=' + runId;
const control = '[data-focus="control-app"]';

function screen() {
  vi.stubGlobal('VideoDecoder', class {});
  vi.stubGlobal('EncodedVideoChunk', class {});
  const frame = { displayWidth: 600, displayHeight: 400, close: vi.fn() };
  // Only draw, dimensions and disposal are used at the canvas boundary.
  const decode = vi.spyOn(H264Decoder.prototype, 'decode').mockResolvedValue(frame as unknown as VideoFrame);
  const trial = launch(route, () => Response.json({ apps: [run] }));
  return { ...trial, frame, decode };
}

describe('phone app runs', () => {
  afterEach(cleanup);

  it('refuses duplicate IDs, wrong tasks and incorrectly advanced byte cursors', () => {
    expect(() => runsFor({ apps: [run, run] }, 11)).toThrow();
    expect(() => runsFor({ apps: [run] }, 12)).toThrow();
    const page = { text: 'été', next: 55, gap: false, more: true };
    expect(printed(page, 50)).toEqual(page);
    expect(() => printed(page, 51)).toThrow();
    expect(() => printed({ ...page, text: '' }, 55)).toThrow();
    expect(printed({ ...page, gap: true }, 12).next).toBe(55);
  });

  it('reconciles an exact link and never opens a different available app', async () => {
    const { wait, viewer, root } = launch(route, () => Response.json({ apps: [{ ...run, id: crypto.randomUUID() }] }));
    await wait('ex-phone-apps .ph-empty strong');
    expect(root.textContent).toContain('App not found');
    expect(viewer).not.toHaveBeenCalled();
  });

  it('does not open a stream on a phone without a video decoder', async () => {
    vi.stubGlobal('VideoDecoder', undefined);
    const { wait, viewer, root } = launch(route, () => Response.json({ apps: [run] }));
    await wait('ex-phone-app-screen [role=status]');
    expect(root.textContent).toContain('Video unavailable');
    expect(viewer).not.toHaveBeenCalled();
  });

  it('reviews the precise command, sends a confirmed action once and reconciles the list', async () => {
    const requests: string[] = [];
    let asking = true;
    const { wait, root, settle } = launch(route, (url, init) => {
      if (init.method === 'POST') {
        expect(url.pathname).toBe('/phone/preview-1/api/desktop-workspace/tasks/11/apps/' + runId);
        requests.push(String(init.body));
        asking = false;
        return Response.json({ accepted: true });
      }
      return Response.json({ apps: [{ ...run, command: ['viewer', 'a b', '\u202eescaped'], state: asking ? 'asking' : 'declined' }] });
    });
    const details = await wait('pre[aria-label="App command"]');
    expect(details.textContent).toContain('"a b"');
    expect(details.textContent).toContain('\\u202eescaped');
    const decline = Array.from(root.querySelectorAll('button')).find(button => button.textContent.trim() === 'Decline')!;
    decline.click();
    await settle();
    expect(requests).toEqual([]);
    const confirm = await wait('[data-focus="confirm-app"]');
    confirm.click(); confirm.click();
    await wait('[data-focus="all-apps"]');
    expect(requests).toEqual(['{"type":"decline"}']);
    expect(root.textContent).toContain('Declined');
  });

  it('uses the output cursor across pages, pauses explicitly and never discards the old text on a read error', async () => {
    const after: string[] = [];
    const { wait, root } = launch(route, url => {
      if (!url.pathname.endsWith('/output')) return Response.json({ apps: [{ ...run, state: 'exited' }] });
      after.push(url.searchParams.get('after')!);
      if (after.length === 1) return Response.json({ text: 'résumé', next: 8, more: true, gap: false });
      if (after.length === 2) return Response.json({ message: 'Output unavailable', code: 'failed' }, { status: 409 });
      return Response.json({ text: ' OK', next: 11, more: false, gap: false });
    });
    (await wait('[data-focus="toggle-output"]')).click();
    const retry = await wait('ex-phone-app-output [role=alert] button');
    expect(root.querySelector('pre')?.textContent).toBe('résumé');
    retry.click();
    await vi.waitFor(() => expect(root.querySelector('pre')?.textContent).toBe('résumé OK'));
    expect(after).toEqual(['0', '8', '8']);
  });

  it('opens only the newly returned run on Launch again and sends the action once', async () => {
    const previous = { ...run, state: 'exited' }, next = { ...run, id: crypto.randomUUID(), state: 'starting' };
    const requests: string[] = [];
    const { root, wait } = launch(route, (_url, init) => {
      if (init.method === 'POST') { requests.push(String(init.body)); return Response.json(next); }
      return Response.json({ apps: requests.length ? [next, previous] : [previous] });
    });
    (await wait('.decision button.ph-button')).click();
    (await wait('[data-focus="confirm-app"]')).click();
    await vi.waitFor(() => expect(root.querySelector('.title [role=status]')?.textContent).toContain('Starting'));
    expect(new URLSearchParams(location.search).get('runId')).toBe(next.id);
    expect(requests).toEqual(['{"type":"again"}']);
  });

  it('reconciles an unconfirmed action without following a mismatched reply or replaying on return', async () => {
    const requests: string[] = [];
    const { root, wait } = launch(route, (_url, init) => {
      if (init.method === 'POST') {
        requests.push(String(init.body));
        return Response.json({ ...run, id: crypto.randomUUID(), command: ['different'] });
      }
      return Response.json({ apps: [{ ...run, state: 'failed' }] });
    });
    (await wait('.decision button.ph-button')).click();
    (await wait('[data-focus="confirm-app"]')).click();
    await vi.waitFor(() => expect(root.textContent).toContain('request may have completed'));
    (await wait('[data-tab=desk]')).click();
    await wait('ex-phone-desk');
    (await wait('[data-tab=tools]')).click();
    await wait('[aria-label="App command"]');
    expect(new URLSearchParams(location.search).get('runId')).toBe(runId);
    expect(root.textContent).toContain('request may have completed');
    expect(requests).toEqual(['{"type":"again"}']);
  });

  it('restores a paused UTF-8 output range and leaves newer text for Latest', async () => {
    const queries: string[] = [];
    const { root, wait } = launch(route, url => {
      if (!url.pathname.endsWith('/output')) return Response.json({ apps: [run] });
      queries.push(url.searchParams.get('after')!);
      if (queries.length === 1) return Response.json({ text: 'été', next: 25, more: false, gap: true });
      return Response.json({ text: queries.length === 2 ? 'été OK' : ' OK', next: 28, more: false, gap: false });
    });
    const output = 'pre[aria-label="App output"]';
    (await wait('[data-focus="toggle-output"]')).click();
    (await wait('[data-focus="pause-output"]:enabled')).click();
    await wait('[data-focus="latest-output"]');
    (await wait('[data-tab=desk]')).click();
    await wait('ex-phone-desk');
    (await wait('[data-tab=tools]')).click();
    const latest = await wait('[data-focus="latest-output"]');
    expect(root.querySelector(output)?.textContent).toBe('été');
    latest.click();
    await vi.waitFor(() => expect(root.querySelector(output)?.textContent).toBe('été OK'));
    expect(queries).toEqual(['0', '20', '25']);
  });

  it('acks after painting, gates touch and keys by the displayed scene and releases on refusal and teardown', async () => {
    const { app, sockets, drawImage, frame, wait, settle } = screen();
    const canvas = await wait('ex-phone-app-screen canvas');
    const socket = sockets[0]!;
    expect(socket.target).toEqual({ taskId: 11, scopeId: 'preview-1' });
    expect(socket.view).toEqual({ kind: 'app', runId });
    socket.show({ sight: 'waiting' });
    await settle();
    socket.show(appPacket(1, 5));
    socket.show({ sight: 'live' });
    expect(socket.sent).toEqual([]);
    const take = await wait(control);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(frame.close).toHaveBeenCalledOnce();
    expect(socket.sent).toEqual([{ seen: 1 }]);
    touch(canvas, 'pointerdown', 20, 40);
    touch(canvas, 'pointerup', 20, 40);
    expect(socket.sent).toHaveLength(1);
    take.click(); await settle();
    touch(canvas, 'pointerdown', 20, 40);
    touch(canvas, 'pointerup', 20, 40);
    expect(socket.sent.slice(-2)).toEqual([
      { scene: 5, input: { kind: 'down', x: 20, y: 40, button: 0 } },
      { scene: 5, input: { kind: 'up', x: 20, y: 40, button: 0 } },
    ]);
    touch(canvas, 'pointerdown', 60, 120);
    touch(canvas, 'pointermove', 60, 80);
    touch(canvas, 'pointerup', 60, 80);
    expect(socket.sent.at(-1)).toMatchObject({ scene: 5, input: { kind: 'wheel', deltaY: 80 } });
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown' }));
    expect(socket.sent.at(-1)).toEqual({ scene: 5, input: { kind: 'key', down: true, code: 'ArrowDown' } });
    socket.show({ refused: 'permission' });
    await settle();
    expect(socket.sent.at(-1)).toEqual({ release: true });
    (await wait(control)).click(); await settle();
    touch(canvas, 'pointerdown', 40, 100);
    socket.show(appPacket(2, 8));
    await settle();
    touch(canvas, 'pointerup', 40, 100);
    expect(socket.sent.slice(-2)).toEqual([{ release: true }, { seen: 2 }]);
    app.destroy();
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  it('disposes late decodes after revocation and sends no acknowledgements for unpainted frames', async () => {
    const { sockets, drawImage, frame, wait, settle, decode } = screen();
    let done!: (frame: VideoFrame) => void;
    decode.mockReturnValueOnce(new Promise<VideoFrame>(resolve => { done = resolve; }));
    await wait('ex-phone-app-screen canvas');
    const socket = sockets[0]!;
    socket.show({ sight: 'live' });
    socket.show(appPacket(1, 9));
    socket.show({ sight: 'locked' });
    done(frame as unknown as VideoFrame);
    await settle();
    expect(frame.close).toHaveBeenCalledOnce();
    expect(drawImage).not.toHaveBeenCalled();
    expect(socket.sent).toEqual([]);
    socket.show({ sight: 'live' });
    socket.show(new ArrayBuffer(4));
    await wait('[data-focus="reconnect-app"]');
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  it('releases a controller on blur, ignores a regressed scene and never acknowledges it', async () => {
    const { sockets, drawImage, wait, settle } = screen();
    const canvas = await wait('ex-phone-app-screen canvas');
    const socket = sockets[0]!;
    socket.show(appPacket(1, 8));
    socket.show({ sight: 'live' });
    (await wait(control)).click();
    await settle();
    window.dispatchEvent(new Event('blur'));
    touch(canvas, 'pointerdown', 60, 120);
    touch(canvas, 'pointerup', 60, 120);
    socket.show(appPacket(2, 7));
    await wait('[data-focus="reconnect-app"]');
    expect(socket.sent).toEqual([{ seen: 1 }, { release: true }]);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  it('keeps unsent text when the channel fills and never types it on reconnect', async () => {
    const { sockets, wait, settle } = screen();
    await wait('ex-phone-app-screen canvas');
    const socket = sockets[0]!;
    socket.show(appPacket(1, 8));
    socket.show({ sight: 'live' });
    (await wait(control)).click();
    await settle();
    (await wait('[data-focus="screen-keyboard"]')).click();
    const field = await wait('textarea') as HTMLTextAreaElement;
    field.value = 'private draft';
    field.dispatchEvent(new Event('input'));
    await settle();
    socket.bufferedAmount = 256 * 1024;
    (await wait('[data-focus="screen-type"]:enabled')).click();
    (await wait('[data-focus="reconnect-app"]')).click();
    const fresh = sockets.at(-1)!;
    expect(fresh).not.toBe(socket);
    fresh.show(appPacket(2, 8));
    fresh.show({ sight: 'live' });
    (await wait(control)).click();
    await settle();
    (await wait('[data-focus="screen-keyboard"]')).click();
    await settle();
    expect(field.value).toBe('private draft');
    expect(fresh.sent).toEqual([{ seen: 2 }]);
  });
});
