import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { BackendResult, LeadMessage, LeadMessagePage, LeadMessagesInput, LeadSendMessageInput } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadFeedStore } from './lead-feed.store';
import { LeadsStore } from './leads.store';

const main = { leadId: 7, view: 'main' } as const;
const thread = { ...main, rootId: 12 };
const side = { leadId: 7, view: 'side' } as const;
function row(id: number, extra: Partial<LeadMessage> = {}): LeadMessage {
  return { id, leadId: 7, rootId: null, author: 'lead', text: 'Reply ' + id, createdAt: '2026-11-15T13:00:00Z', side: false, ...extra };
}
function page(messages: LeadMessage[], root?: LeadMessage): BackendResult<LeadMessagePage> {
  return { ok: true, value: { messages, root, sideAvailable: true, unreadSide: 0, unreadThreads: 1, pendingCount: 0 } };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function settle() {
  for (let count = 0; count < 4; count++) { TestBed.tick(); await Promise.resolve(); }
}
function setup() {
  const scopeId = signal<string | null>('scope'), navigationEpoch = signal(1), leadsRevision = signal(1);
  const open = vi.fn<LeadsStore['open']>();
  const bridge = {
    leadMessages: vi.fn(async (_scope: string, input: LeadMessagesInput) => input.rootId ?
      page([row(15, { rootId: input.rootId })], row(input.rootId)) : page([row(12)])),
    leadSendMessage: vi.fn(async (_scope: string, input: LeadSendMessageInput): Promise<BackendResult<LeadMessage>> =>
      ({ ok: true, value: row(16, { ...input, author: 'user', rootId: input.rootId ?? null, delivery: 'queued' }) })),
    leadMarkRead: vi.fn(async () => ({ ok: true, value: undefined })),
  };
  TestBed.configureTestingModule({ providers: [LeadFeedStore,
    { provide: ELEVENEX_BRIDGE, useValue: bridge },
    { provide: WorkspaceStore, useValue: { navigationEpoch, leadsRevision } },
    { provide: LeadsStore, useValue: { scopeId, open, selectedLead: signal({ id: 7, state: 'active', working: 4 }) } },
  ] });
  const feed = TestBed.inject(LeadFeedStore);
  feed.open(main);
  feed.active.set(true);
  return { bridge, feed, scopeId, navigationEpoch, leadsRevision, open };
}

describe('Lead human messages', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('resumes both panes independently with bounded historical reads and no acknowledgements', async () => {
    const { feed, bridge, navigationEpoch } = setup();
    await settle();
    feed.open(thread);
    await settle();
    feed.list()!.position.anchor = { id: 12, before: 34, count: 40, offset: -3 };
    const position = feed.thread()!.position;
    position.anchor = { id: 15, before: 81, count: 64, offset: -12 };
    position.selection = { start: 5, end: 5, scroll: 0 };
    feed.focus(feed.thread()!, 'editor');
    feed.edit(thread, 'Keep this draft');
    feed.detach();
    feed.enter(22);
    feed.enter(7);
    feed.active.set(true);
    await settle();
    expect(bridge.leadMessages).toHaveBeenCalledWith('scope', { leadId: 7, view: 'main', before: 34, limit: 40 });
    expect(bridge.leadMessages).toHaveBeenCalledWith('scope', { leadId: 7, view: 'main', rootId: 12, before: 81, limit: 64 });
    expect(feed.thread()?.position).toEqual(position);
    expect(feed.draft(thread)).toBe('Keep this draft');
    await feed.markRead(feed.thread()!);
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
    navigationEpoch.set(2);
    await settle();
    feed.enter(7);
    expect(feed.list()?.position).toEqual({});
    expect(feed.thread()).toBeNull();
  });

  it('honors one explicit reply jump, rejects a nearby row, and never opens a side thread implicitly', async () => {
    const { feed, bridge } = setup();
    await settle();
    const destination = { rootId: 12, messageId: 16 };
    feed.enter(7, destination);
    await settle();
    expect(bridge.leadMessages).toHaveBeenCalledWith('scope', { leadId: 7, rootId: 12, view: 'main', before: 17, limit: 32 });
    expect(feed.thread()?.error()).toContain('unavailable');
    expect(feed.thread()?.page()).toBeNull();
    await feed.load(feed.thread()!, false, true);
    expect(feed.thread()?.page()?.messages[0]?.id).toBe(15);
    feed.detach();
    feed.enter(7, destination);
    expect(feed.thread()?.jump).toBeUndefined();
    feed.enter(7, { ...destination });
    expect(feed.thread()?.jump).toBe(16);
    feed.enter(7, { messageId: Number.MAX_SAFE_INTEGER });
    feed.active.set(true);
    await settle();
    expect(feed.list()?.error()).toContain('unavailable');
  });

  it('keeps the original visit when a result points back into the same Lead', async () => {
    const { feed } = setup();
    await settle();
    feed.open(thread);
    feed.focus(feed.thread()!, 'editor');
    feed.edit(thread, 'Continue here');
    feed.enter(7, { messageId: 12 });
    await settle();
    expect(feed.thread()).toBeNull();
    feed.enter(7);
    expect(feed.thread()?.target).toEqual(thread);
    expect(feed.thread()?.position.focus).toBe('editor');
    expect(feed.draft(thread)).toBe('Continue here');
  });

  it('keeps a current public reply live and only falls back to history for a distant result', async () => {
    const { feed, bridge, leadsRevision } = setup();
    await settle();
    feed.enter(7, { rootId: 12, messageId: 15 });
    await settle();
    const current = feed.thread()!;
    expect(current.historical()).toBe(false);
    expect(bridge.leadMessages.mock.calls.filter(([, input]) => input.rootId)).toHaveLength(1);
    await feed.markRead(current);
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
    // The pane consumes the jump only after positioning the rendered message.
    current.jump = undefined;
    feed.active.set(false);
    await feed.markRead(current);
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
    feed.active.set(true);
    await settle();
    await feed.markRead(current);
    expect(bridge.leadMarkRead).toHaveBeenCalledWith('scope', { leadId: 7, rootId: 12, throughId: 15 });
    bridge.leadMessages.mockImplementation(async (_scope, input) => input.rootId
      ? page([row(input.before ? 13 : 17, { rootId: 12 })], row(12)) : page([row(12)]));
    leadsRevision.set(2);
    await settle();
    expect(current.page()?.messages.at(-1)?.id).toBe(17);
    feed.enter(7, { rootId: 12, messageId: 13 });
    await settle();
    const old = feed.thread()!;
    expect(old.historical()).toBe(true);
    expect(old.page()?.messages.at(-1)?.id).toBe(13);
    old.jump = undefined;
    await feed.markRead(old);
    expect(bridge.leadMarkRead).toHaveBeenCalledTimes(1);
  });

  it('keeps new writing independent from late receipts and from other threads and machines', async () => {
    const { feed, bridge, navigationEpoch } = setup();
    const held = deferred<BackendResult<LeadMessage>>();
    bridge.leadSendMessage.mockReturnValueOnce(held.promise);
    feed.edit(main, 'Main draft');
    feed.open(thread);
    await settle();
    const pane = feed.thread()!;
    feed.edit(thread, 'Please check');
    expect(feed.send(pane, 'Please check')).toBe(true);
    expect(feed.draft(thread)).toBe('');
    feed.edit(thread, 'Keep writing');
    feed.open(side);
    feed.edit(side, 'Different question');
    const sent = bridge.leadSendMessage.mock.calls[0]![1];
    held.resolve({ ok: true, value: row(16, { author: 'user', rootId: 12, requestId: sent.requestId }) });
    await settle();
    expect(feed.pending(thread)).toHaveLength(0);
    expect(feed.draft(thread)).toBe('Keep writing');
    expect(feed.draft(side)).toBe('Different question');
    expect(feed.draft(main)).toBe('Main draft');
    expect(feed.draft({ ...thread, rootId: 13 })).toBe('');
    navigationEpoch.set(2);
    await settle();
    expect(feed.draft(thread)).toBe('');
  });

  it('reconciles an unknown outcome without replay and retries only with the original identity', async () => {
    const { feed, bridge, scopeId } = setup();
    bridge.leadSendMessage.mockRejectedValueOnce(new Error('Lost IPC reply'));
    await settle();
    const pane = feed.list()!;
    feed.send(pane, 'Go ahead');
    feed.edit(main, 'A different idea');
    await settle();
    expect(feed.pending(main)[0]?.status).toBe('Unconfirmed');
    scopeId.set(null);
    await settle();
    scopeId.set('new lease');
    await settle();
    expect(bridge.leadSendMessage).toHaveBeenCalledTimes(1);
    feed.retry(pane, feed.pending(main)[0]!);
    await settle();
    expect(bridge.leadSendMessage.mock.calls[1]).toEqual(['new lease', bridge.leadSendMessage.mock.calls[0]![1]]);
    expect(feed.draft(main)).toBe('A different idea');
    expect(feed.pending(main)).toHaveLength(0);
  });

  it('checks one exact public reply in place, keeping the draft and history position while a second check is ignored', async () => {
    const { feed, bridge } = setup();
    const request = row(15, { author: 'user', rootId: 12, requestId: 'original', delivery: 'unconfirmed' });
    const pending = row(17, { author: 'user', rootId: 12, requestId: 'next', delivery: 'queued' });
    bridge.leadMessages.mockImplementation(async (_scope, input) =>
      input.rootId ? page([request, pending], row(12)) : page([row(12)]));
    feed.open(thread);
    await settle();
    const pane = feed.thread()!;
    pane.position.anchor = { id: 15, offset: 4, count: 2, before: 18 };
    pane.historical.set(true);
    feed.edit(thread, 'Keep this draft');
    const held = deferred<BackendResult<LeadMessagePage>>();
    bridge.leadMessages.mockClear().mockReturnValueOnce(held.promise);
    const checking = feed.checkDelivery(pane, request);
    expect(pane.checking()).toBe(15);
    expect(await feed.checkDelivery(pane, request)).toBeNull();
    expect(bridge.leadMessages).toHaveBeenCalledExactlyOnceWith('scope', {
      leadId: 7, rootId: 12, view: 'main', before: 16, limit: 1, checkMessageId: 15,
    });
    held.resolve(page([{ ...request, delivery: 'accepted', progress: { phase: 'syncing', sessionId: 901 } }], row(12)));
    expect(await checking).toBe('changed');
    expect(pane.page()?.messages).toEqual([{ ...request, delivery: 'accepted', progress: { phase: 'syncing', sessionId: 901 } }, pending]);
    expect(pane.checking()).toBeNull();
    expect(pane.position.anchor?.offset).toBe(4);
    expect(pane.historical()).toBe(true);
    expect(feed.draft(thread)).toBe('Keep this draft');
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
  });

  it('checks a thread root as a main post and rejects a neighbouring, foreign, side or unrelated receipt', async () => {
    const { feed, bridge } = setup();
    const root = row(12, { author: 'user', requestId: 'mine', delivery: 'accepted', progress: { phase: 'syncing' } });
    bridge.leadMessages.mockImplementation(async (_scope, input) =>
      input.rootId ? page([row(13, { rootId: 12 })], root) : page([root]));
    feed.open(thread);
    await settle();
    const pane = feed.thread()!;
    for (const change of [{ id: 11 }, { leadId: 8 }, { author: 'lead' } as const, { side: true }, { rootId: 10 }, { requestId: 'foreign' }]) {
      bridge.leadMessages.mockResolvedValueOnce(page([{ ...root, ...change }]));
      expect(await feed.checkDelivery(pane, root)).toBe('unavailable');
      expect(pane.page()?.root).toBe(root);
    }
    expect(await feed.checkDelivery(pane, root)).toBe('unchanged');
    expect(bridge.leadMessages).toHaveBeenLastCalledWith('scope', {
      leadId: 7, view: 'main', before: 13, limit: 1, checkMessageId: 12,
    });
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
  });

  it('reserves saved-reply checks for explicit public status requests, never refreshes or side questions', async () => {
    const { feed, bridge, leadsRevision } = setup();
    const post = row(12, { author: 'user', delivery: 'accepted', progress: { phase: 'syncing' } });
    const question = row(13, { author: 'user', delivery: 'unconfirmed', side: true });
    bridge.leadMessages.mockImplementation(async (_scope, input) => page([input.view === 'side' ? question : post]));
    await settle();
    leadsRevision.set(2); await settle();
    expect(await feed.checkDelivery(feed.list()!, post)).toBe('unchanged');
    feed.refresh(); await settle();
    feed.open(side); await settle();
    expect(await feed.checkDelivery(feed.list()!, question)).toBeNull();
    feed.refresh(); await settle();
    const reads = bridge.leadMessages.mock.calls.map(([, input]) => input);
    expect(reads.filter(input => 'checkMessageId' in input)).toEqual([
      { leadId: 7, view: 'main', before: 13, limit: 1, checkMessageId: 12 },
    ]);
    expect(reads.at(-1)?.view).toBe('side');
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
  });

  it('updates the receipt at an older reading position without jumping to the live tail', async () => {
    const { feed, bridge, leadsRevision } = setup();
    const pending = row(12, { author: 'user', delivery: 'accepted', progress: { phase: 'active', milestone: 'Checking' } });
    bridge.leadMessages.mockResolvedValueOnce(page([pending, row(14)]));
    await settle();
    const pane = feed.list()!;
    pane.position.anchor = { id: 12, before: 15, offset: -3, count: 2 };
    pane.historical.set(true);
    bridge.leadMessages.mockImplementation(async (_scope, input) => input.before === 15
      ? page([{ ...pending, progress: { phase: 'syncing' } }, row(14)]) : page([row(50)]));
    leadsRevision.set(3);
    await settle();
    expect(pane.page()?.messages.map(item => item.id)).toEqual([12, 14]);
    expect(pane.page()?.messages[0]?.progress).toEqual({ phase: 'syncing' });
    expect(pane.position.anchor?.offset).toBe(-3);
    expect(pane.historical()).toBe(true);
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
  });

  it('keeps new replies flowing after inspecting Activity above the live edge and falls back when displaced', async () => {
    const { feed, bridge, leadsRevision } = setup();
    const pending = row(12, { author: 'user', delivery: 'accepted' });
    const anchor = { id: 12, before: 15, offset: -8, count: 2, live: true };
    bridge.leadMessages.mockResolvedValue(page([pending, row(14)]));
    await settle();
    feed.list()!.position.anchor = anchor;
    feed.detach();
    feed.enter(7);
    feed.active.set(true);
    await settle();
    expect(feed.list()?.historical()).toBe(false);
    bridge.leadMessages.mockResolvedValue(page([{ ...pending, delivery: 'completed' }, row(14), row(16)]));
    leadsRevision.set(2); await settle();
    expect(feed.list()?.page()?.messages.at(-1)?.id).toBe(16);
    expect(feed.list()?.position.anchor).toEqual(anchor);
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
    feed.detach();
    bridge.leadMessages.mockImplementation(async (_scope, input) => input.before === 15
      ? page([{ ...pending, delivery: 'completed' }, row(14)]) : page([row(100)]));
    feed.enter(7);
    feed.active.set(true); await settle();
    expect(feed.list()?.historical()).toBe(true);
    expect(feed.list()?.page()?.messages.map(item => item.id)).toEqual([12, 14]);
    expect(feed.list()?.position.anchor).toEqual(anchor);
  });

  it('rejects a stale receipt after a scope switch and retains the later live update', async () => {
    const { feed, bridge, scopeId } = setup();
    const request = row(12, { author: 'user', requestId: 'A', delivery: 'unconfirmed' });
    bridge.leadMessages.mockResolvedValueOnce(page([request]));
    await settle();
    const pane = feed.list()!, held = deferred<BackendResult<LeadMessagePage>>();
    bridge.leadMessages.mockReturnValueOnce(held.promise);
    const check = feed.checkDelivery(pane, request);
    scopeId.set('new lease');
    const reply = { ...request, delivery: 'accepted' as const, progress: { phase: 'active' as const, milestone: 'Current result' } };
    bridge.leadMessages.mockResolvedValueOnce(page([reply]));
    await settle();
    held.resolve(page([{ ...request, delivery: 'completed' }]));
    expect(await check).toBeNull();
    await settle();
    expect(pane.page()?.messages).toEqual([reply]);
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
  });

  it('drops stale reads, rejects wrong lanes, and never marks the thread index as seen', async () => {
    const { feed, bridge } = setup();
    const held = deferred<BackendResult<LeadMessagePage>>();
    bridge.leadMessages.mockReturnValueOnce(held.promise);
    await settle();
    feed.open(side);
    await settle();
    expect(feed.list()?.error()).toContain('another conversation');
    held.resolve(page([row(91)]));
    await settle();
    expect(feed.list()?.page()).toBeNull();
    feed.open({ ...main, view: 'threads' });
    await settle();
    await feed.markRead(feed.list()!);
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
    feed.open(thread);
    await settle();
    await feed.markRead(feed.thread()!);
    await feed.markRead(feed.thread()!);
    expect(bridge.leadMarkRead).toHaveBeenCalledExactlyOnceWith('scope', { leadId: 7, rootId: 12, throughId: 15 });
  });

  it('only resends a terminal failure explicitly, retaining the failed side reply and new draft', async () => {
    const { feed, bridge } = setup();
    const target = { ...side, rootId: 12 };
    const root = row(12, { side: true });
    const failed = row(13, { side: true, rootId: 12, author: 'user', text: 'Which browsers?', delivery: 'failed', requestId: 'original' });
    const uncertain = row(14, { ...failed, id: 14, delivery: 'unconfirmed', requestId: 'unknown' });
    bridge.leadMessages.mockImplementation(async (_scope, input) => input.rootId ? page([failed, uncertain], root) : page([root]));
    feed.open(side);
    feed.open(target);
    await settle();
    const pane = feed.thread()!;
    feed.edit(target, 'Another question');
    feed.resend(pane, uncertain);
    feed.resend(feed.list()!, failed);
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
    feed.resend(pane, failed);
    feed.resend(pane, failed);
    expect(bridge.leadSendMessage).toHaveBeenCalledTimes(1);
    const sent = bridge.leadSendMessage.mock.calls[0]![1];
    expect(sent).toMatchObject({ leadId: 7, rootId: 12, side: true, text: failed.text });
    expect(sent.requestId).not.toBe(failed.requestId);
    await settle();
    expect(feed.draft(target)).toBe('Another question');
    expect(pane.page()?.messages).toContainEqual(failed);
    expect(bridge.leadSendMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps writes disabled for unavailable side questions and rejects mismatched receipts', async () => {
    const { bridge, feed } = setup();
    feed.open(side);
    bridge.leadMessages.mockResolvedValueOnce({ ok: true, value: { messages: [], unreadThreads: 0, unreadSide: 0, pendingCount: 0, sideAvailable: false } });
    await settle();
    expect(feed.send(feed.list()!, 'Why?')).toBe(false);
    feed.open(main);
    await settle();
    bridge.leadSendMessage.mockResolvedValueOnce({ ok: true, value: row(22, { author: 'user', requestId: 'other' }) });
    feed.send(feed.list()!, 'Continue');
    await settle();
    expect(feed.pending(main)[0]?.status).toBe('Unconfirmed');
    expect(feed.list()?.page()?.messages.map(item => item.id)).toEqual([12]);
  });

  it('accepts a second message during an outstanding send and reconciles by request ID in either order', async () => {
    const { bridge, feed, leadsRevision } = setup();
    const held = deferred<BackendResult<LeadMessage>>();
    bridge.leadSendMessage.mockReturnValueOnce(held.promise);
    await settle();
    const pane = feed.list()!;
    expect(feed.send(pane, 'First')).toBe(true);
    expect(feed.send(pane, 'Second')).toBe(true);
    await settle();
    expect(feed.pending(main).map(item => item.input.text)).toEqual(['First']);
    const sent = bridge.leadSendMessage.mock.calls[0]![1];
    bridge.leadMessages.mockResolvedValue(page([row(22, { author: 'user', requestId: sent.requestId })]));
    leadsRevision.set(2);
    await settle();
    held.resolve({ ok: false, error: { code: 'timeout', message: 'Lost receipt' } });
    await settle();
    expect(feed.pending(main)).toEqual([]);
    expect(bridge.leadSendMessage).toHaveBeenCalledTimes(2);
  });

  it('accepts multiple plain messages and pairs out-of-order replies without redirecting the conversation', async () => {
    const { feed, bridge, leadsRevision, open } = setup();
    const messages: LeadMessage[] = [];
    bridge.leadMessages.mockImplementation(async () => page([...messages]));
    bridge.leadSendMessage.mockImplementation(async (_scope, input) => {
      const id = messages.length + 1;
      const saved = row(id, { ...input, author: 'user', delivery: 'accepted', progress: { phase: 'active' } });
      messages.push(saved);
      return { ok: true, value: saved };
    });
    await settle();
    const pane = feed.list()!;
    for (const text of ['Check the charge', 'Read the receipt', 'Look at the order', 'Check the email']) {
      expect(feed.send(pane, text)).toBe(true);
    }
    feed.edit(main, 'Keep writing');
    await settle();
    const inputs = bridge.leadSendMessage.mock.calls.map(([, input]) => input);
    expect(inputs).toHaveLength(4);
    expect(new Set(inputs.map(input => input.requestId)).size).toBe(4);
    for (const input of inputs) expect(Object.keys(input).sort()).toEqual(['leadId', 'requestId', 'text']);
    for (const source of [3, 2, 4]) {
      const result = messages.length + 1;
      messages[source - 1] = { ...messages[source - 1]!, delivery: 'completed', progress: undefined,
        response: { sourceMessageId: source, resultMessageId: result } };
      messages.push(row(result, { response: { sourceMessageId: source } }));
      leadsRevision.update(value => value + 1); await settle();
    }
    expect(feed.thread()).toBeNull();
    expect(feed.draft(main)).toBe('Keep writing');
    expect(pane.page()?.messages.map(message => message.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(pane.page()?.messages[0]?.progress?.phase).toBe('active');
    expect(open).not.toHaveBeenCalled();
    feed.openResult(pane, messages[1]!);
    expect(open).toHaveBeenCalledExactlyOnceWith('lead', { leadId: 7, destination: { messageId: 6, sourceMessageId: 2 } });
    expect(bridge.leadSendMessage).toHaveBeenCalledTimes(4);
  });

  it('sends a thread follow-up only to its original root with no extra options', async () => {
    const { feed, bridge } = setup();
    feed.open(thread);
    await settle();
    const pane = feed.thread()!;
    expect(feed.send(pane, 'Next step')).toBe(true);
    await settle();
    expect(bridge.leadSendMessage).toHaveBeenCalledExactlyOnceWith('scope', {
      leadId: 7, rootId: 12, requestId: expect.any(String), text: 'Next step',
    });
  });

  it('jumps to the exact main reply even when the answer is older than the newest page', async () => {
    const { feed, bridge, open } = setup();
    const source = row(12, { author: 'user', delivery: 'completed', lastReplyId: 99,
      response: { sourceMessageId: 12, resultMessageId: 15 } });
    const reply = row(15, { response: { sourceMessageId: 12 } });
    bridge.leadMessages.mockResolvedValueOnce(page([source]));
    await settle();
    feed.edit(main, 'Keep this draft');
    feed.openResult(feed.list()!, source);
    const destination = { messageId: 15, sourceMessageId: 12 };
    expect(open).toHaveBeenCalledExactlyOnceWith('lead', { leadId: 7, destination });
    bridge.leadMessages.mockImplementation(async (_scope, input) => input.before === 16 ? page([reply]) : page([row(99)]));
    feed.enter(7, destination); await settle();
    expect(bridge.leadMessages).toHaveBeenCalledWith('scope', { leadId: 7, view: 'main', before: 16, limit: 32 });
    expect(feed.list()?.page()?.messages).toEqual([reply]);
    expect(feed.list()?.jump).toBe(15);
    expect(feed.list()?.historical()).toBe(true);
    expect(feed.draft(main)).toBe('Keep this draft');
    expect(feed.thread()).toBeNull();
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
  });

  it('rejects a stale in-thread result source even when the reply ID and root match', async () => {
    const { feed, bridge, scopeId, open } = setup();
    const source = row(14, { author: 'user', rootId: 12, delivery: 'completed',
      response: { sourceMessageId: 14, resultMessageId: 18 } });
    const unrelated = row(18, { rootId: 12, response: { sourceMessageId: 13 } });
    bridge.leadMessages.mockImplementation(async (_scope, input) => input.rootId
      ? page([source, unrelated], row(12)) : page([row(12)]));
    feed.open(thread); await settle();
    const original = feed.thread()!;
    feed.openResult(original, source);
    const destination = { rootId: 12, messageId: 18, sourceMessageId: 14 };
    expect(open).toHaveBeenCalledExactlyOnceWith('lead', { leadId: 7, destination });
    feed.enter(7, destination); await settle();
    expect(feed.thread()?.error()).toContain('unavailable');
    expect(feed.thread()?.page()).toBeNull();
    feed.openResult(original, source);
    feed.open(thread); await settle();
    scopeId.set('another lease');
    feed.openResult(feed.thread()!, source);
    expect(open).toHaveBeenCalledOnce();
    expect(bridge.leadMarkRead).not.toHaveBeenCalled();
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
  });

  it('does not navigate to the wrong original post on an older page', async () => {
    const { feed, bridge } = setup();
    const stale = row(14, { author: 'user', delivery: 'completed', response: { sourceMessageId: 14, resultMessageId: 91 } });
    bridge.leadMessages.mockImplementation(async (_scope, input) => input.before === 15 ? page([stale]) : page([row(100)]));
    feed.enter(7, { messageId: 14, resultMessageId: 18 }); await settle();
    expect(feed.list()?.error()).toContain('unavailable');
    expect(feed.list()?.page()).toBeNull();
    expect(bridge.leadSendMessage).not.toHaveBeenCalled();
  });

  it('keeps a side question in its own lane and never steals a newer draft on acceptance', async () => {
    const { feed, bridge } = setup();
    const open = vi.fn();
    bridge.leadMessages.mockResolvedValue(page([row(2, { side: true })]));
    feed.open(side);
    await settle();
    feed.send(feed.list()!, 'What changed?', open);
    feed.edit(side, 'Next question');
    await settle();
    expect(bridge.leadSendMessage.mock.calls[0]![1]).toMatchObject({ side: true, leadId: 7 });
    expect(feed.draft(side)).toBe('Next question');
    expect(open).not.toHaveBeenCalled();
    feed.send(feed.list()!, 'Next question', open);
    await settle();
    expect(open).toHaveBeenCalledOnce();
  });

  it('uses the activity cursor for older thread pages, independent of the root id', async () => {
    const { feed, bridge } = setup();
    feed.open({ ...main, view: 'threads' });
    bridge.leadMessages.mockResolvedValueOnce({ ok: true, value: {
      messages: [row(3, { lastReplyId: 100, replyCount: 1 })], nextBefore: 100, unreadThreads: 1, unreadSide: 0, pendingCount: 0, sideAvailable: true,
    } });
    await settle();
    bridge.leadMessages.mockResolvedValueOnce(page([row(50, { lastReplyId: 87, replyCount: 2 })]));
    await feed.load(feed.list()!, true);
    expect(bridge.leadMessages.mock.calls.at(-1)?.[1]).toMatchObject({ view: 'threads', before: 100 });
    expect(feed.list()?.page()?.messages.map(item => item.id)).toEqual([50, 3]);
  });
});
