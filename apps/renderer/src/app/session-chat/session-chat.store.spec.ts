import type { BackendApi } from '@elevenex/shared';
import { parseBrowserElements, SESSION_CHAT_RETAINED_SEND_LIMIT } from '@elevenex/shared';
import { conditionalChatRows, parseChatCacheProof } from '@elevenex/shared';
import { chatCacheDigest } from './session-chat-conditional';
import { TestBed } from "@angular/core/testing";
import { signal } from "@angular/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BackendResult,
  BackendClientState,
  ElevenexBridge,
  SessionChatDraftSnapshot,
  SessionChatDraftText,
  SessionChatItem,
  SessionChatPage,
  SessionChatState,
  SessionChatStreamEvent,
} from "@elevenex/shared";
import {
  BackendClientService,
  BACKEND_API, ELEVENEX_BRIDGE,
} from "../backend/backend-client.service";
import { SessionDraft, type StartingSession, SessionChatDrafts } from "./session-chat-drafts";
import { SessionChatOutbox } from './session-chat-outbox';
import { SessionChatStore } from "./session-chat.store";
import { SessionChatLoadingPolicy, SESSION_CHAT_PROGRESSIVE_LOADING, SESSION_CHAT_SLOW_OPEN_MS } from './session-chat-loading';
import { chatExchanges } from "./session-chat-transcript";
const state: SessionChatState = {
  provider: "codex",
  phase: "idle",
  canInterrupt: false,
  error: null,
  model: null,
  models: [],
  reasoning: null,
  plan: false,
  permissionMode: null,
  permissionModes: [],
  context: null,
  queue: [],
  queuePaused: false,
  permission: null,
  question: null,
  activity: [],
};
const item = (
  id: string,
  kind: SessionChatItem["kind"],
  text: string,
  extra: Partial<SessionChatItem> = {},
): SessionChatItem => ({
  id,
  kind,
  text,
  timestamp: "2026-10-28T12:00:00Z",
  toolId: null,
  toolName: null,
  toolKind: null,
  input: "",
  error: false,
  truncated: false,
  ...extra,
});
const page = (
  sessionId = 2,
  patch: Partial<SessionChatPage> = {},
): SessionChatPage => ({
  taskId: 1,
  sessionId,
  reset: true,
  cursor: "cursor",
  before: null,
  items: [],
  events: [],
  state,
  ...patch,
});
const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
type DraftBridge = Pick<ElevenexBridge, 'sessionChatDraftRead' | 'sessionChatDraftSave'>;
function setup(options: { outbox?: boolean; initial?: Promise<BackendResult<SessionChatPage>>; progressive?: boolean; localDrafts?: DraftBridge; scopeId?: string; stream?: boolean } = {}) {
  const scope = signal<BackendClientState>({
    revision: 1,
    scope: { id: options.scopeId ?? "scope", environment: { kind: "local" as const } },
  });
  const listeners = new Set<(event: SessionChatStreamEvent) => void>();
  const visibilityListeners = new Set<(hidden: boolean) => void>();
  const bridge = {
    onWindowHiddenChanged: (listener: (hidden: boolean) => void) => {
      visibilityListeners.add(listener);
      return () => { visibilityListeners.delete(listener); };
    },
    sessionChatRead: vi.fn(async (_scope, input) => ok(page(input.sessionId))),
    sessionChatTurnWork: vi.fn<BackendApi['sessionChatTurnWork']>(async () =>
      ({ ok: false, error: { code: 'transport', message: 'No activity fixture.' } })),
    sessionChatDelivery: vi.fn<BackendApi['sessionChatDelivery']>(async () =>
      ({ ok: false, error: { code: 'http', status: 404, message: 'Older engine' } })),
    sessionChatCommand: vi.fn<NonNullable<BackendApi["sessionChatCommand"]>>(async () => ok({ accepted: true as const })),
    sessionChatCancel: vi.fn(async () => undefined),
    sessionChatWatch: vi.fn<ElevenexBridge['sessionChatWatch']>(async () => ok({ accepted: true })),
    sessionChatUnwatch: vi.fn<ElevenexBridge['sessionChatUnwatch']>(async () => undefined),
    sessionChatAcknowledge: vi.fn<ElevenexBridge['sessionChatAcknowledge']>(async () => undefined),
    onSessionChatStream: vi.fn<ElevenexBridge['onSessionChatStream']>(listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
  } satisfies Pick<
    ElevenexBridge & BackendApi,
    "sessionChatRead" | "sessionChatTurnWork" | "sessionChatDelivery" | "sessionChatCommand" | "sessionChatCancel" |
    "sessionChatWatch" | "sessionChatUnwatch" | "sessionChatAcknowledge" | "onSessionChatStream" | "onWindowHiddenChanged"
  >;
  if (options.initial) bridge.sessionChatRead.mockImplementationOnce(() => options.initial!);
  TestBed.configureTestingModule({
    providers: [
      SessionChatStore,
      SessionChatDrafts,
      ...(options.outbox ? [SessionChatOutbox] : []),
      ...(options.progressive === undefined ? [] : [{ provide: SESSION_CHAT_PROGRESSIVE_LOADING, useValue: options.progressive }]),
      { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useValue: { ...bridge, ...options.localDrafts } },
      { provide: BackendClientService, useValue: { state: scope } },
    ],
  });
  if (options.localDrafts) TestBed.inject(SessionChatDrafts).selectMachine({ kind: 'local' });
  const store = TestBed.inject(SessionChatStore);
  store.open({ scopeId: options.scopeId ?? "scope", taskId: 1, sessionId: 2 }, false, options.stream);
  const receive = (index: number, event: Pick<Extract<SessionChatStreamEvent, { type: 'page' }>, 'type' | 'delivery' | 'page'> | { type: 'reconnecting' }) => {
    const [scopeId, input] = bridge.sessionChatWatch.mock.calls[index]!;
    for (const listener of [...listeners]) listener({
      scopeId, watchId: input.watchId, taskId: input.taskId, sessionId: input.sessionId, ...event,
    });
  };
  const minimize = (hidden: boolean) => {
    for (const listener of visibilityListeners) listener(hidden);
    TestBed.tick();
  };
  return { store, bridge, scope, receive, minimize };
}

function localDraftBridge() {
  const records = new Map<string, SessionChatDraftText>();
  const key = (taskId: number, sessionId: number | null) => `${taskId}/${sessionId}`;
  return {
    sessionChatDraftRead: vi.fn<DraftBridge['sessionChatDraftRead']>(async (_environment, target) =>
      ({ identity: 'test-machine', draft: records.get(key(target.taskId, target.sessionId)) ?? { text: '' } })),
    sessionChatDraftSave: vi.fn<DraftBridge['sessionChatDraftSave']>(async (_environment, _identity, edit) => {
      if (edit.fromCreation) records.delete(key(edit.target.taskId, null));
      const target = key(edit.target.taskId, edit.target.sessionId);
      if (edit.draft.text || edit.draft.pending || edit.draft.retained?.length) records.set(target, edit.draft);
      else records.delete(target);
    }),
  };
}

it('coalesces seen writes and rejects late acknowledgments across completions and selection changes', async () => {
  const { store, bridge } = setup(); await settle();
  const first = '2026-11-14T12:00:00.000Z', next = '2026-11-14T12:01:00.000Z';
  store.state.set({ ...state, unseenCompletionAt: first });
  const pending = deferred<BackendResult<{ readonly accepted: true }>>();
  bridge.sessionChatCommand.mockImplementationOnce(() => pending.promise);
  const seen = store.markSeen(); await store.markSeen();
  expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  store.state.set({ ...state, unseenCompletionAt: next });
  pending.resolve(ok({ accepted: true })); await seen;
  expect(store.state()?.unseenCompletionAt).toBe(next);
  store.historical.set(true); await store.markSeen();
  expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  store.historical.set(false); store.setActive(false); await store.markSeen();
  expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  store.setActive(true);
  const old = deferred<BackendResult<{ readonly accepted: true }>>();
  bridge.sessionChatCommand.mockImplementationOnce(() => old.promise);
  const late = store.markSeen();
  store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false); await settle();
  store.state.set({ ...state, unseenCompletionAt: next });
  old.resolve(ok({ accepted: true })); await late;
  expect(store.state()?.unseenCompletionAt).toBe(next);
});

it('retains unseen state after a failed acknowledgment and supports older engines without the field', async () => {
  const { store, bridge } = setup(); await settle();
  await store.markSeen(); expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  const at = '2026-11-14T12:00:00.000Z'; store.state.set({ ...state, unseenCompletionAt: at });
  bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Offline' } });
  await store.markSeen(); expect(store.state()?.unseenCompletionAt).toBe(at);
  await store.markSeen(); expect(store.state()?.unseenCompletionAt).toBeNull();
});

it('retains conversation inputs on idle heartbeats and keeps transient poll failures quiet', async () => {
  const { store, bridge } = setup(); await settle();
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [item('prompt', 'user', 'Keep this conversation')] })));
  await store.refresh();
  const exchanges = store.exchanges(), items = store.items(), previousState = store.state();
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: false, state: structuredClone(state) })));
  await vi.advanceTimersByTimeAsync(80);
  expect(store.exchanges()).toBe(exchanges);
  expect(store.items()).toBe(items);
  expect(store.state()).toBe(previousState);
  expect(store.loading()).toBe(false);
  bridge.sessionChatRead.mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Temporary failure' } });
  await vi.advanceTimersByTimeAsync(80);
  expect(store.error()).toBe('');
  expect(store.exchanges()).toBe(exchanges);
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: false, events: [{ type: 'item', item: item('answer', 'assistant', 'New output still arrives') }] })));
  await vi.advanceTimersByTimeAsync(3000);
  expect(store.exchanges()[0]?.answer).toBe('New output still arrives');
  bridge.sessionChatRead.mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Explicit failure' } });
  await store.refresh();
  expect(store.error()).toBe('Explicit failure');
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});
afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('releases the watch and resumes its cursor only after both Electron and the document are visible', async () => {
  const { store, bridge, receive, minimize } = setup({ stream: true });
  receive(0, { type: 'page', delivery: 1, page: page(2, { cursor: 'visible', items: [item('p', 'user', 'Hello')] }) });
  await settle();
  minimize(true);
  expect(bridge.sessionChatUnwatch).toHaveBeenCalledTimes(1);
  receive(0, { type: 'page', delivery: 2, page: page(2, { cursor: 'stale', items: [] }) });
  expect(await store.refresh()).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(bridge.sessionChatWatch).toHaveBeenCalledTimes(1);
  expect(store.items()[0]?.id).toBe('p');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  minimize(false);
  expect(bridge.sessionChatWatch).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  TestBed.tick();
  expect(bridge.sessionChatWatch).toHaveBeenCalledTimes(2);
  expect(bridge.sessionChatWatch.mock.lastCall?.[1].after).toBe('visible');
});

it('cancels a pending legacy read on minimize and ignores its late result', async () => {
  const pending = deferred<BackendResult<SessionChatPage>>();
  const { store, bridge, minimize } = setup({ initial: pending.promise });
  minimize(true);
  expect(bridge.sessionChatCancel).toHaveBeenCalledExactlyOnceWith('scope', bridge.sessionChatRead.mock.calls[0]?.[1].requestId);
  pending.resolve(ok(page(2, { items: [item('stale', 'assistant', 'Previous read')] })));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(store.items()).toEqual([]);
  expect(bridge.sessionChatRead).toHaveBeenCalledTimes(1);
  minimize(false);
  await settle();
  expect(bridge.sessionChatRead).toHaveBeenCalledTimes(2);
});

it('applies live pages once, preserves replies during reconnect, and rejects deliveries from the refreshed watch', async () => {
  const { store, bridge, receive } = setup({ stream: true });
  const prompt = item('prompt', 'user', 'Check the workspace');
  const partial = item('reply', 'assistant', 'Reviewing');
  const initial = page(2, { cursor: 'cursor-1', items: [prompt, partial], next: null });
  receive(0, { type: 'page', delivery: 1, page: initial });
  const next = page(2, { cursor: 'cursor-2', reset: false, events: [{ type: 'delta', id: 'reply', text: ' the files' }], next: null });
  receive(0, { type: 'page', delivery: 2, page: next });
  receive(0, { type: 'page', delivery: 2, page: next });
  expect(store.exchanges().map(exchange => exchange.answer)).toEqual(['Reviewing the files']);
  expect(bridge.sessionChatAcknowledge).toHaveBeenCalledTimes(2);
  receive(0, { type: 'reconnecting' });
  await vi.advanceTimersByTimeAsync(901);
  expect(store.streamError()).toBe('Reconnecting to this conversation…');
  expect(store.exchanges().length).toBe(1);
  const caughtUp = page(2, { cursor: 'cursor-3', reset: false, next: null, events: [
    { type: 'delta', id: 'reply', text: ' and tests' },
  ] });
  receive(0, { type: 'page', delivery: 3, page: caughtUp });
  expect(store.streamError()).toBe('');
  const refresh = store.refresh();
  receive(0, { type: 'page', delivery: 4, page: page(2, { items: [item('late', 'user', 'Ignore')] }) });
  receive(1, { type: 'page', delivery: 1, page: page(2, { next: null, items: [
    prompt, { ...partial, text: 'Reviewing the files and tests' },
  ] }) });
  expect(await refresh).toBe(true);
  expect(store.exchanges().map(exchange => [exchange.id, exchange.answer])).toEqual([['prompt', 'Reviewing the files and tests']]);
  expect(bridge.sessionChatUnwatch).toHaveBeenCalledWith('scope', bridge.sessionChatWatch.mock.calls[0]?.[1].watchId);
  expect(bridge.sessionChatAcknowledge).toHaveBeenCalledTimes(4);
  expect(bridge.sessionChatRead).not.toHaveBeenCalled();
});

it('applies ordered tail chunks without replacing history and still handles mixed and earlier deltas', () => {
  const { store, bridge, receive } = setup({ stream: true });
  const earlier = item('earlier', 'assistant', 'A');
  const tail = item('reply', 'assistant', 'B');
  const items = [item('first', 'user', 'Previous prompt'), earlier, item('prompt', 'user', 'Current prompt'), tail];
  receive(0, { type: 'page', delivery: 1, page: page(2, { items, next: null }) });
  const fresh = store.fresh();
  const history = store.exchanges()[0];

  receive(0, { type: 'page', delivery: 2, page: page(2, { reset: false, next: null, events: [
    { type: 'delta', id: tail.id, text: '1' },
    { type: 'delta', id: tail.id, text: '2' },
  ] }) });
  expect(store.items().at(-1)?.text).toBe('B12');
  expect(store.items()[1]).toBe(earlier);
  expect(store.exchanges()[0]).toBe(history);
  expect(store.fresh()).toBe(fresh);

  receive(0, { type: 'page', delivery: 3, page: page(2, { reset: false, next: null, events: [
    { type: 'delta', id: earlier.id, text: '+' },
    { type: 'item', item: { ...tail, text: 'Replacement' } },
    { type: 'delta', id: tail.id, text: '!' },
    { type: 'delta', id: 'missing', text: 'Ignore' },
  ] }) });
  expect(store.exchanges().map(exchange => exchange.answer)).toEqual(['A+', 'Replacement!']);
  expect(bridge.sessionChatAcknowledge).toHaveBeenLastCalledWith('scope', expect.any(String), 3);
});

it.each(['stream', 'poll'] as const)('opens a split turn atomically through %s and keeps its start as tools arrive', async transport => {
  const prompt = item('prompt', 'user', 'Check the workspace');
  const intro = item('intro', 'assistant', 'I will check the workspace.');
  const tools = Array.from({ length: 321 }, (_, index) =>
    item(`command-${index}`, 'tool_use', '', {
      toolName: 'Command', toolId: `command-${index}`, toolKind: 'bash',
      receipt: { id: `result-${index}`, error: false },
    }));
  const progress = item('progress', 'assistant', 'The checks are underway.');
  const running = { ...state, phase: 'running', activePromptId: prompt.id } as const;
  const records = [prompt, intro, ...tools, progress];
  const tail = page(2, { cursor: 'live-tail', items: records.slice(-80), before: records.at(-80)!.id,
    next: null, leadingPrompt: prompt, state: running });
  const initial = deferred<BackendResult<SessionChatPage>>();
  const prefix = deferred<BackendResult<SessionChatPage>>();
  const { store, bridge, receive } = setup({
    stream: transport === 'stream', initial: transport === 'poll' ? initial.promise : undefined,
  });
  bridge.sessionChatRead.mockImplementation(async (_scope, request) => {
    const end = records.findIndex(row => row.id === request.before);
    const start = Math.max(0, end - 80);
    if (start === 0) return prefix.promise;
    return ok(page(2, { reset: false, items: records.slice(start, end), before: records[start]!.id,
      next: records[end - 1]!.id, leadingPrompt: prompt, state: running }));
  });
  if (transport === 'stream') receive(0, { type: 'page', delivery: 1, page: tail });
  else initial.resolve(ok(tail));
  await settle();
  expect(store.loading()).toBe(true);
  expect(store.exchanges()).toEqual([]);
  expect(bridge.sessionChatAcknowledge).not.toHaveBeenCalled();

  const previous = item('previous', 'user', 'An earlier request');
  prefix.resolve(ok(page(2, { reset: false, items: [previous, ...records.slice(0, records.length % 80)], next: 'earlier-edge' })));
  await vi.waitFor(() => expect(store.loading()).toBe(false));
  expect(store.items()).toEqual([previous, ...records]);
  expect(store.before()).toBeNull();
  expect(store.next()).toBeNull();
  expect(store.exchanges()).toEqual([expect.objectContaining({ id: previous.id }), expect.objectContaining({
    id: prompt.id, status: 'live', answer: progress.text,
    steps: [expect.objectContaining({ id: intro.id, kind: 'say', text: intro.text }),
      ...tools.map(tool => expect.objectContaining({ id: tool.id, status: 'done' }))],
  })]);

  const update = page(2, { cursor: 'live-update', reset: false, next: null, state: running,
    events: [{ type: 'delta', id: progress.id, text: ' Still running.' }] });
  if (transport === 'stream') {
    expect(bridge.sessionChatAcknowledge).toHaveBeenCalledTimes(1);
    receive(0, { type: 'page', delivery: 2, page: update });
  } else {
    bridge.sessionChatRead.mockResolvedValueOnce(ok(update));
    await vi.advanceTimersByTimeAsync(80);
    expect(bridge.sessionChatRead.mock.calls.at(-1)?.[1].after).toBe('live-tail');
  }
  expect(store.items()[0]).toBe(previous);
  expect(store.exchanges().at(-1)?.answer).toBe(progress.text + ' Still running.');
});

it.each(['poll', 'stream'] as const)('fills earlier turns on open through %s without scrolling or rolling back live output', async transport => {
  const prompt = item('sixth', 'user', 'Heads-up on two small hunks');
  const reply = item('working', 'assistant', 'Checking');
  const running = { ...state, phase: 'running', canInterrupt: true, activePromptId: prompt.id } as const;
  const tail = page(2, { cursor: 'live', items: [prompt, reply], before: prompt.id, next: null, state: running });
  const history = Array.from({ length: 5 }, (_, i) => item('prompt-' + i, 'user', 'Earlier request ' + i));
  const prefix = deferred<BackendResult<SessionChatPage>>();
  const initial = deferred<BackendResult<SessionChatPage>>();
  const streaming = transport === 'stream';
  const { store, bridge, receive } = setup({ stream: streaming, initial: streaming ? undefined : initial.promise });
  expect((streaming ? bridge.sessionChatWatch : bridge.sessionChatRead).mock.calls[0]?.[1]).toHaveProperty('opening', true);
  bridge.sessionChatRead.mockImplementationOnce(() => prefix.promise);
  if (streaming) receive(0, { type: 'page', delivery: 1, page: tail });
  else initial.resolve(ok(tail));
  await settle();
  expect(store.loading()).toBe(false);
  expect(store.exchanges().at(-1)?.answer).toBe('Checking');
  expect(bridge.sessionChatRead.mock.calls.at(-1)?.[1]).toMatchObject({ before: prompt.id });
  const update = page(2, { reset: false, state: running, cursor: 'advanced', next: null,
    events: [{ type: 'delta', id: reply.id, text: ' both files' }] });
  if (streaming) receive(0, { type: 'page', delivery: 2, page: update });
  else {
    bridge.sessionChatRead.mockResolvedValueOnce(ok(update));
    await vi.advanceTimersByTimeAsync(80);
  }
  const liveTurn = store.exchanges().at(-1);
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: history.slice(0, 3) })));
  prefix.resolve(ok(page(2, { items: history.slice(3), before: history[3]!.id })));
  await settle();
  expect(store.before()).toBeNull();
  expect(store.exchanges().map(turn => turn.id)).toEqual([...history.map(row => row.id), prompt.id]);
  expect(store.exchanges().at(-1)).toBe(liveTurn);
  expect(liveTurn).toMatchObject({ answer: 'Checking both files', status: 'live' });
  expect(store.state()).toBe(running);
  expect(store.historical()).toBe(false);
  expect(bridge.sessionChatUnwatch).not.toHaveBeenCalled();
  if (streaming) expect(bridge.sessionChatAcknowledge).toHaveBeenCalledTimes(2);
  else {
    await vi.advanceTimersByTimeAsync(80);
    expect(bridge.sessionChatRead.mock.calls.at(-1)?.[1].after).toBe('advanced');
  }
});

it('cancels a background history read on navigation and reconciles a cached running conversation before accepting controls', async () => {
  const target = { scopeId: 'scope', taskId: 1, sessionId: 2 };
  const prompt = item('current', 'user', 'Current request');
  const earlier = item('earlier', 'user', 'Earlier request');
  const earlierReply = item('answer', 'assistant', 'Done');
  const running = { ...state, phase: 'running', canInterrupt: true, activePromptId: prompt.id } as const;
  const pending = deferred<BackendResult<SessionChatPage>>();
  const { store, bridge, receive } = setup({ stream: true });
  bridge.sessionChatRead.mockImplementationOnce(() => pending.promise);
  receive(0, { type: 'page', delivery: 1, page: page(2, { cursor: 'live', before: earlier.id,
    state: running, items: [earlier, earlierReply, prompt] }) });
  const requestId = bridge.sessionChatRead.mock.calls[0]![1].requestId;
  store.open({ ...target, sessionId: 3 }, false, true);
  expect(bridge.sessionChatCancel).toHaveBeenCalledWith('scope', requestId);
  store.open(target, false, true);
  expect(store.items()).toEqual([earlier, earlierReply, prompt]);
  expect(store.confirmingLiveState()).toBe(true);
  await expect(store.perform({ type: 'stop' })).resolves.toBe(false);
  expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  expect(bridge.sessionChatWatch.mock.calls.at(-1)?.[1].after).toBeUndefined();
  pending.resolve(ok(page(2, { items: [item('obsolete', 'user', 'Removed')] })));
  await settle();
  expect(store.items()[0]).toBe(earlier);
  receive(2, { type: 'page', delivery: 1, page: page(2, { state: { ...state, historyRewrite: 'new' }, items: [earlier] }) });
  expect(store.confirmingLiveState()).toBe(false);
  expect(store.items()).toEqual([earlier]);
});

it('revalidates the last applied live text, keeps old row identities and resumes streaming after a cached opening', async () => {
  vi.useRealTimers();
  const { store, bridge, receive } = setup({ stream: true });
  const selection = { scopeId: 'scope', taskId: 1, sessionId: 2 };
  const prompt = item('prompt', 'user', 'Check this');
  const text = item('reply', 'assistant', 'Checking');
  const running = { ...state, phase: 'running' as const, activePromptId: 'prompt' };
  receive(0, { type: 'page', delivery: 1, page: page(2, { cacheVersion: 1, next: null, items: [prompt, text], state: running }) });
  receive(0, { type: 'page', delivery: 2, page: page(2, { reset: false, state: running,
    events: [{ type: 'delta', id: 'reply', text: ' both' }] }) });
  store.open({ ...selection, sessionId: 3 }, false, true);
  store.open(selection, false, true);
  expect(store.exchanges()[0]?.answer).toBe('Checking both');
  expect(store.confirmingLiveState()).toBe(true);
  await vi.waitFor(() => expect(bridge.sessionChatWatch).toHaveBeenCalledTimes(3));
  const request = bridge.sessionChatWatch.mock.calls[2]![1];
  const encoded = await conditionalChatRows([prompt, { ...text, text: 'Checking both files' }], parseChatCacheProof(request.known), chatCacheDigest);
  expect(encoded.items).toEqual([]);
  expect(encoded.reuse?.at(-1)?.append).toBe(' files');
  receive(2, { type: 'page', delivery: 1, page: page(2, { ...encoded, state: running, next: null }) });
  expect(store.items()[0]).toBe(prompt);
  expect(store.confirmingLiveState()).toBe(false);
  receive(2, { type: 'page', delivery: 2, page: page(2, { reset: false, state: running,
    events: [{ type: 'delta', id: 'reply', text: '.' }] }) });
  expect(store.exchanges()[0]?.answer).toBe('Checking both files.');
});

it('abandons late cache verification on navigation and retries an inapplicable conditional response once', async () => {
  vi.useRealTimers();
  const { store, bridge, receive } = setup({ stream: true });
  const target = { scopeId: 'scope', taskId: 1, sessionId: 2 };
  const elsewhere = { ...target, sessionId: 3 };
  receive(0, { type: 'page', delivery: 1, page: page(2, { cacheVersion: 1, items: [item('old', 'user', 'Cached')] }) });
  store.open(elsewhere, false, true);
  store.open(target, false, true);
  store.open(elsewhere, false, true);
  store.open(target, false, true);
  await vi.waitFor(() => expect(bridge.sessionChatWatch).toHaveBeenCalledTimes(4));
  expect(bridge.sessionChatWatch.mock.calls[3]![1].known).toBeTruthy();
  receive(3, { type: 'page', delivery: 1, page: page(2, { cacheVersion: 1, reuse: [{ at: 0, from: 6, count: 1 }] }) });
  expect(bridge.sessionChatWatch).toHaveBeenCalledTimes(5);
  expect(bridge.sessionChatWatch.mock.calls[4]![1].known).toBeUndefined();
  receive(4, { type: 'page', delivery: 1, page: page(2, { cacheVersion: 1, items: [item('replacement', 'user', 'Rewritten')] }) });
  expect(store.items().map(row => row.id)).toEqual(['replacement']);
});

it('shares the adjacent read with a reader who reaches the opening limit', async () => {
  const pending = deferred<BackendResult<SessionChatPage>>();
  const { store, bridge, receive } = setup({ stream: true });
  const prompts = Array.from({ length: 80 }, (_, i) => item(String(i), 'user', 'Question ' + i));
  bridge.sessionChatRead.mockImplementationOnce(() => pending.promise);
  receive(0, { type: 'page', delivery: 1, page: page(2, { items: prompts, before: '0' }) });
  const paging = store.older();
  expect(bridge.sessionChatRead).toHaveBeenCalledTimes(1);
  expect(bridge.sessionChatCancel).not.toHaveBeenCalled();
  pending.resolve(ok(page(2, { items: [item('previous', 'user', 'Previous')] })));
  await paging;
  expect(store.before()).toBeNull();
  expect(store.items()[0]?.id).toBe('previous');
});

it('retains a bounded, readable suffix of a large transcript only for its verified machine and task', async () => {
  setup(); await settle();
  const drafts = TestBed.inject(SessionChatDrafts);
  const target = { scopeId: 'scope', taskId: 1, sessionId: 2 };
  const prompt = item('prompt', 'user', 'Inspect the full output');
  const rows = [prompt, ...Array.from({ length: 180 }, (_, i) => item(String(i), 'system', 'é'.repeat(8000)))];
  drafts.history.remember(target, { items: rows, state, before: null, leadingPrompt: null });
  const snapshot = drafts.history.get(target)!;
  expect(new TextEncoder().encode(JSON.stringify(snapshot.items)).byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(snapshot.before).toBe(snapshot.items[0]?.id);
  expect(snapshot.leadingPrompt).toBe(prompt);
  expect(snapshot.items.at(-1)).toBe(rows.at(-1));
  expect(drafts.history.get({ ...target, taskId: 3 })).toBeUndefined();
  drafts.rebind('scope', 'recovered');
  expect(drafts.history.get(target)).toBeUndefined();
  const recovered = { ...target, scopeId: 'recovered' };
  expect(drafts.history.get(recovered)).toBe(snapshot);
  drafts.selectMachine({ kind: 'local' });
  drafts.entry(recovered);
  expect(drafts.history.get(recovered)).toBeUndefined();
});

it('cancels turn hydration on navigation and does not apply or acknowledge its late result', async () => {
  const prompt = item('prompt', 'user', 'Check the workspace');
  const reply = item('reply', 'assistant', 'Almost done.');
  const prefix = deferred<BackendResult<SessionChatPage>>();
  const { store, bridge, receive } = setup({ stream: true });
  bridge.sessionChatRead.mockImplementationOnce(() => prefix.promise);
  receive(0, { type: 'page', delivery: 1, page: page(2, { items: [reply], before: reply.id, leadingPrompt: prompt }) });
  const requestId = bridge.sessionChatRead.mock.calls[0]![1].requestId;
  store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false, true);
  expect(bridge.sessionChatCancel).toHaveBeenCalledWith('scope', requestId);
  prefix.resolve(ok(page(2, { items: [prompt] })));
  await settle();
  expect(bridge.sessionChatAcknowledge).not.toHaveBeenCalled();
  expect(store.exchanges()).toEqual([]);
});

it('restarts hydration on a rewrite and opens a finished raw turn with its earlier commentary', async () => {
  const oldPrompt = item('old-prompt', 'user', 'Original request');
  const oldReply = item('old-reply', 'assistant', 'Obsolete reply');
  const prompt = item('new-prompt', 'user', 'Revised request');
  const comment = item('comment', 'assistant', 'I found the issue.', { assistantPhase: 'commentary' });
  const reply = item('reply', 'assistant', 'The issue is fixed.', { assistantPhase: 'final' });
  const rewritten = { ...state, historyRewrite: 'rewritten' };
  const { store, bridge } = setup({ initial: Promise.resolve(ok(page(2, {
    items: [oldReply], before: oldReply.id, leadingPrompt: oldPrompt,
  }))) });
  bridge.sessionChatRead
    .mockResolvedValueOnce(ok(page(2, { state: rewritten })))
    .mockResolvedValueOnce(ok(page(2, { state: rewritten, items: [reply], before: reply.id, leadingPrompt: prompt })))
    .mockResolvedValueOnce(ok(page(2, { state: rewritten, items: [prompt, comment], next: comment.id })));
  await vi.waitFor(() => expect(store.loading()).toBe(false));
  expect(store.items()).toEqual([prompt, comment, reply]);
  expect(store.exchanges()).toEqual([expect.objectContaining({
    id: prompt.id, status: 'done', answer: reply.text,
    steps: [expect.objectContaining({ id: comment.id, kind: 'say', text: comment.text })],
  })]);
});

it('keeps a paged reading window pinned and starts from a fresh snapshot after a forward read reaches latest', async () => {
  const { store, bridge, receive } = setup({ stream: true, progressive: false });
  const records = Array.from({ length: 320 }, (_, index) => item(String(index + 1), 'user', `Prompt ${index + 1}`));
  receive(0, { type: 'page', delivery: 1, page: page(2, { items: records, before: '1', next: null }) });
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
    items: [item('0', 'user', 'Earlier prompt')], before: null, next: '0',
  })));
  await store.older();
  expect(store.historical()).toBe(true);
  const prior = store.items();
  expect(bridge.sessionChatWatch.mock.calls[1]?.[1].after).toBe('cursor');
  receive(1, { type: 'page', delivery: 1, page: page(2, {
    cursor: 'new-live-cursor', next: null, items: [item('later', 'user', 'New output')], state: { ...state, phase: 'running' },
  }) });
  expect(store.items()).toBe(prior);
  expect(store.running()).toBe(true);
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [records.at(-1)!, item('reply', 'assistant', 'Already read')], next: null })));
  await store.newer();
  expect(bridge.sessionChatWatch.mock.calls[2]?.[1].after).toBeUndefined();
  receive(2, { type: 'page', delivery: 1, page: page(2, { items: [records.at(-1)!, item('reply', 'assistant', 'Already read')], next: null }) });
  expect(store.exchanges().at(-1)?.answer).toBe('Already read');
  expect(store.historical()).toBe(false);
});

it('releases the stream when a chat is inactive and resumes its last applied cursor without reopening after a send', async () => {
  const { store, bridge, receive } = setup({ stream: true });
  receive(0, { type: 'page', delivery: 1, page: page(2, { cursor: 'live-1', next: null }) });
  TestBed.tick();
  await store.submit({ text: 'Check this', context: [], intent: 'send' });
  expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  expect(bridge.sessionChatWatch).toHaveBeenCalledTimes(1);
  store.setActive(false);
  TestBed.tick();
  expect(bridge.sessionChatUnwatch).toHaveBeenCalledTimes(1);
  store.setActive(true);
  TestBed.tick();
  expect(bridge.sessionChatWatch.mock.calls[1]?.[1].after).toBe('live-1');
  expect(bridge.sessionChatRead).not.toHaveBeenCalled();
  TestBed.resetTestingModule();
  expect(bridge.sessionChatUnwatch).toHaveBeenCalledTimes(2);
});

it('rechecks saved history when switching back to a cached conversation', async () => {
  const selection = { scopeId: 'scope', taskId: 1, sessionId: 2 };
  const prompt = item('first', 'user', 'First prompt');
  const reply = item('first-reply', 'assistant', 'First reply');
  const { store, bridge, receive } = setup({ stream: true });
  receive(0, { type: 'page', delivery: 1, page: page(2, { items: [prompt, reply], cursor: 'old-tail' }) });
  store.open({ ...selection, sessionId: 3 }, false, true);
  store.open(selection, false, true);

  expect(store.items()).toEqual([prompt, reply]);
  expect(bridge.sessionChatWatch.mock.calls[2]?.[1].after).toBeUndefined();
  const followUp = item('follow-up', 'user', 'Next prompt');
  const answer = item('follow-up-reply', 'assistant', 'Latest saved reply');
  receive(2, { type: 'page', delivery: 1, page: page(2, { items: [prompt, reply, followUp, answer] }) });
  expect(store.exchanges().map(exchange => exchange.answer)).toEqual([reply.text, answer.text]);
});

describe("session chat ownership", () => {
  it('restores separate composer texts after relaunch and remembers explicitly clearing one', async () => {
    const localDrafts = localDraftBridge(), original = setup({ localDrafts });
    const second = { scopeId: 'scope', taskId: 1, sessionId: 3 };
    await settle();
    original.store.setDraft('  café\n\t👩🏽‍💻  ');
    original.store.open(second, false);
    await settle();
    expect(original.store.draft()).toBe('');
    original.store.setDraft('Another conversation');
    TestBed.resetTestingModule();

    const reopened = setup({ localDrafts, scopeId: 'relaunched' });
    await settle();
    expect(reopened.store.draft()).toBe('  café\n\t👩🏽‍💻  ');
    reopened.store.setDraft('');
    reopened.store.open({ ...second, scopeId: 'relaunched' }, false);
    await settle();
    expect(reopened.store.draft()).toBe('Another conversation');
    expect(reopened.bridge.sessionChatCommand).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    expect((await localDrafts.sessionChatDraftRead({ kind: 'local' }, { taskId: 1, sessionId: 2 })).draft.text).toBe('');
  });

  it('rejects a late draft read from the previous machine even when conversation IDs match', async () => {
    const localDrafts = localDraftBridge(), first = deferred<SessionChatDraftSnapshot>();
    localDrafts.sessionChatDraftRead.mockReturnValueOnce(first.promise);
    const { store, scope } = setup({ localDrafts });
    const environment = { kind: 'remote', hostId: 'another-machine' } as const;
    TestBed.inject(SessionChatDrafts).selectMachine(environment);
    scope.set({ revision: 2, scope: { id: 'remote-scope', environment } });
    store.open({ scopeId: 'remote-scope', taskId: 1, sessionId: 2 }, false);
    await settle();
    store.setDraft('Writing for this machine');
    first.resolve({ identity: 'previous-machine', draft: { text: 'Old machine draft' } });
    await settle();
    expect(store.draft()).toBe('Writing for this machine');
    expect(localDrafts.sessionChatDraftSave).toHaveBeenCalledExactlyOnceWith(environment, 'test-machine', {
      target: { taskId: 1, sessionId: 2 }, draft: { text: 'Writing for this machine' },
    });
  });

  it('preserves typing during local hydration and moves a creation draft to the confirmed session', async () => {
    const localDrafts = localDraftBridge(), { store, bridge } = setup({ localDrafts });
    await settle();
    const restored = deferred<SessionChatDraftSnapshot>();
    localDrafts.sessionChatDraftRead.mockReturnValueOnce(restored.promise);
    const drafts = TestBed.inject(SessionChatDrafts);
    const draft = drafts.start(1);
    store.openDraft({ id: 'local-creation', scopeId: 'scope', taskId: 1, status: 'creating', draft });
    store.setDraft('New typing');
    const target = { taskId: 1, sessionId: 4 };
    const selection = { ...target, scopeId: 'scope' };
    drafts.adopt(selection, draft);
    store.open(selection, false);
    await settle();
    await store.submit({ text: store.draft(), intent: 'send', context: [] });
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    restored.resolve({ identity: 'test-machine', draft: { text: 'Saved while creating' } });
    await settle();
    expect(store.draft()).toBe('Saved while creating\n\nNew typing');
    expect(localDrafts.sessionChatDraftSave).toHaveBeenLastCalledWith({ kind: 'local' }, 'test-machine', {
      target, draft: { text: store.draft() }, fromCreation: true,
    });
  });

  it('clears accepted text locally without removing input written during the send', async () => {
    const localDrafts = localDraftBridge(), { store, bridge } = setup({ localDrafts });
    await settle();
    const command = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(command.promise);
    store.setDraft('Ready to send');
    const sending = store.submit({ text: 'Ready to send', intent: 'send', context: [] });
    expect(store.draft()).toBe('');
    store.setDraft('Next idea');
    const saved = async () => (await localDrafts.sessionChatDraftRead({ kind: 'local' }, { taskId: 1, sessionId: 2 })).draft;
    expect(await saved()).toEqual({ text: 'Next idea', pending: { id: expect.any(String), text: 'Ready to send' } });
    command.resolve(ok({ accepted: true as const }));
    await sending;
    expect(await saved()).toEqual({ text: 'Next idea' });
    expect(store.draft()).toBe('Next idea');
  });

  it('journals new writing independently when the draft receipt slots are full', async () => {
    const localDrafts = localDraftBridge();
    const target = { taskId: 1, sessionId: 2 };
    const retained = Array.from({ length: SESSION_CHAT_RETAINED_SEND_LIMIT }, (_, i) =>
      ({ id: crypto.randomUUID(), text: 'Previous ' + i }));
    await localDrafts.sessionChatDraftSave({ kind: 'local' }, 'test-machine', {
      target, draft: { text: 'New request', retained },
    });
    const { store, bridge } = setup({ localDrafts, outbox: true });
    store.outbox!.connect('scope');
    await settle(); TestBed.tick(); await settle();
    expect(store.submissionBlocked()).toBe(false);
    await store.submit({ text: store.draft(), intent: 'queue', context: [] });
    TestBed.tick(); await settle();
    expect(bridge.sessionChatCommand).toHaveBeenCalledExactlyOnceWith('scope', expect.objectContaining({
      ...target, deliveryId: expect.any(String), action: { type: 'send', text: 'New request', queue: true },
    }));
    expect(store.draft()).toBe('');
    expect(store.retained()).toEqual(retained);
    expect(store.outbox!.items()).toEqual([]);
  });

  it('keeps a pre-receipt interrupted send separate from a usable draft after relaunch', async () => {
    const localDrafts = localDraftBridge();
    const target = { taskId: 1, sessionId: 2 };
    await localDrafts.sessionChatDraftSave({ kind: 'local' }, 'test-machine', {
      target, draft: { text: 'An earlier message', checkDelivery: true },
    });
    const { store, bridge } = setup({ localDrafts, scopeId: 'relaunched' });
    await settle(); TestBed.tick();
    expect(store.draft()).toBe('');
    expect(store.retained()).toEqual([{ id: null, text: 'An earlier message' }]);
    expect(store.submissionBlocked()).toBe(false);
    store.setDraft('A new message');
    await store.submit({ text: store.draft(), intent: 'send', context: [] });
    expect(bridge.sessionChatCommand).toHaveBeenCalledExactlyOnceWith('relaunched', expect.objectContaining({
      action: { type: 'send', text: 'A new message', queue: false },
    }));
    expect(localDrafts.sessionChatDraftSave).toHaveBeenLastCalledWith({ kind: 'local' }, 'test-machine', {
      target, draft: { text: '', retained: [{ id: null, text: 'An earlier message' }] },
    });
  });

  it('uses a bounded window with the override and does not interpret long polls as a slow connection', async () => {
    const { store, bridge } = setup({ progressive: false }); await settle();
    expect(bridge.sessionChatRead.mock.calls[0]?.[1].loadingMode).toBe('window');
    const poll = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockImplementationOnce(() => poll.promise);
    await vi.advanceTimersByTimeAsync(9000);
    expect(store.progressiveLoading()).toBe(false);
    expect(bridge.sessionChatCancel).not.toHaveBeenCalled();
  });

  it('projects compact prompts and final replies without allowing live output to replace a saved answer', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [
      item('saved', 'user', 'Saved question', { completedTurn: {
        revision: 'a'.repeat(64), endId: 'outcome', beforeReply: 108, total: 108,
        counts: { read: 14, run: 3 }, failures: 1, duration: 98,
        reply: [item('reply', 'assistant', 'Final answer', { truncated: true })],
      } }),
      item('incoming', 'assistant', 'A new run has started'),
    ], state: { ...state, phase: 'running' } })));
    await store.refresh();
    expect(bridge.sessionChatRead.mock.calls.at(-1)?.[1]).toMatchObject({ loadingMode: 'progressive', summarizeCompleted: true, summarizeRecent: true });
    expect(store.exchanges()).toMatchObject([
      {
        id: 'saved', status: 'done', answer: 'Final answer', answerId: 'reply', steps: [], duration: 98,
        deferredWork: { counts: { read: 14, run: 3 }, failures: 1, busy: false, ready: false },
      },
      { status: 'live', answer: 'A new run has started' },
    ]);
    expect(store.presentedItems().map(row => row.id)).toEqual(['saved', 'reply', 'incoming']);
  });

  it('switches the app to progressive pages after 1.75 seconds and rejects the cancelled window', async () => {
    const first = deferred<BackendResult<SessionChatPage>>();
    const second = deferred<BackendResult<SessionChatPage>>();
    const { store, bridge, scope } = setup({ initial: first.promise, progressive: false });
    bridge.sessionChatRead.mockImplementationOnce(() => second.promise);
    await vi.advanceTimersByTimeAsync(1749);
    expect(store.progressiveLoading()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.progressiveLoading()).toBe(true);
    expect(store.loading()).toBe(true);
    expect(bridge.sessionChatCancel).toHaveBeenCalledWith('scope', bridge.sessionChatRead.mock.calls[0]![1].requestId);
    expect(bridge.sessionChatRead.mock.calls[1]?.[1].loadingMode).toBe('progressive');
    expect(bridge.sessionChatRead.mock.calls[1]?.[1].opening).toBeUndefined();
    first.resolve(ok(page(2, { items: [item('stale', 'assistant', 'Old larger response')] })));
    await settle(); expect(store.state()).toBeNull();
    second.resolve(ok(page(2, { items: [item('latest', 'assistant', 'Latest reply')] })));
    await settle(); expect(store.items().at(-1)?.id).toBe('latest');
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false);
    await settle(); expect(store.progressiveLoading()).toBe(true);
    expect(bridge.sessionChatRead.mock.calls.at(-1)?.[1].loadingMode).toBe('progressive');
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 2 }, false);
    expect(store.progressiveLoading()).toBe(true);
    expect(bridge.sessionChatRead.mock.calls.at(-1)?.[1].loadingMode).toBe('progressive');
    TestBed.inject(SessionChatDrafts).rebind('scope', 'reconnected');
    scope.set({ revision: 2, scope: { id: 'reconnected', environment: { kind: 'local' } } });
    store.open({ scopeId: 'reconnected', taskId: 1, sessionId: 2 }, false);
    expect(store.progressiveLoading()).toBe(false);
    expect(bridge.sessionChatRead.mock.calls.at(-1)?.[1].loadingMode).toBe('window');
  });

  it('shares the fallback with other chat owners and replaces their pending initial windows', async () => {
    const first = deferred<BackendResult<SessionChatPage>>();
    const second = deferred<BackendResult<SessionChatPage>>();
    const { store, bridge } = setup({ initial: first.promise, progressive: false });
    bridge.sessionChatRead.mockImplementationOnce(() => second.promise);
    const other = TestBed.runInInjectionContext(() => new SessionChatStore());
    other.open({ scopeId: 'scope', taskId: 2, sessionId: 3 }, false);
    await vi.advanceTimersByTimeAsync(SESSION_CHAT_SLOW_OPEN_MS);
    expect(store.progressiveLoading()).toBe(true);
    expect(other.progressiveLoading()).toBe(true);
    expect(bridge.sessionChatRead.mock.calls.filter(([, read]) => read.sessionId === 3).map(([, read]) => read.loadingMode))
      .toEqual(['window', 'progressive']);
    expect(bridge.sessionChatCancel).toHaveBeenCalledTimes(2);
    first.resolve(ok(page(2, { items: [item('stale-2', 'assistant', 'Old window')] })));
    second.resolve(ok(page(3, { items: [item('stale-3', 'assistant', 'Old window')] })));
    await settle();
    expect(store.items()).toEqual([]);
    expect(other.items()).toEqual([]);
    const next = TestBed.runInInjectionContext(() => new SessionChatStore());
    next.open({ scopeId: 'scope', taskId: 3, sessionId: 4 }, false);
    expect(next.progressiveLoading()).toBe(true);
    expect(bridge.sessionChatRead.mock.calls.at(-1)?.[1].loadingMode).toBe('progressive');
  });

  it('clears the opening deadline on success, navigation, hiding and destruction', async () => {
    const first = deferred<BackendResult<SessionChatPage>>();
    const { store, bridge } = setup({ initial: first.promise, progressive: false });
    await vi.advanceTimersByTimeAsync(SESSION_CHAT_SLOW_OPEN_MS - 1);
    first.resolve(ok(page())); await settle();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.progressiveLoading()).toBe(false);
    const next = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockImplementationOnce(() => next.promise);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false);
    await vi.advanceTimersByTimeAsync(1000);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 4 }, false);
    await settle(); await vi.advanceTimersByTimeAsync(2000);
    expect(store.progressiveLoading()).toBe(false);
    bridge.sessionChatRead.mockImplementationOnce(() => next.promise);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 5 }, false);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(store.progressiveLoading()).toBe(false);
    TestBed.resetTestingModule();
    const calls = bridge.sessionChatRead.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(bridge.sessionChatRead).toHaveBeenCalledTimes(calls);
  });

  it('opens with progressive summaries on the first request and keeps it pending past the fallback deadline', async () => {
    const first = deferred<BackendResult<SessionChatPage>>();
    const { store, bridge } = setup({ initial: first.promise });
    expect(store.progressiveLoading()).toBe(true);
    expect(bridge.sessionChatRead.mock.calls[0]?.[1]).toMatchObject({ loadingMode: 'progressive', summarizeCompleted: true });
    await vi.advanceTimersByTimeAsync(SESSION_CHAT_SLOW_OPEN_MS);
    expect(bridge.sessionChatRead).toHaveBeenCalledTimes(1);
    expect(bridge.sessionChatCancel).not.toHaveBeenCalled();
    first.resolve(ok(page()));
    await settle();
  });

  it('does not let a stale connection enable fallback on the reconnected app', async () => {
    const { store, scope } = setup({ progressive: false }); await settle();
    const policy = TestBed.inject(SessionChatLoadingPolicy);
    scope.set({ revision: 2, scope: null });
    expect(policy.enableProgressive('scope')).toBe(false);
    scope.set({ revision: 3, scope: { id: 'new-scope', environment: { kind: 'local' } } });
    expect(policy.enableProgressive('scope')).toBe(false);
    expect(store.progressiveLoading()).toBe(false);
  });
  it.each(['idle', 'running'] as const)('keeps HTTP read failures quiet while %s and resumes from the same cursor', async (phase) => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [item('prompt', 'user', 'Existing prompt')], state: { ...state, phase },
    })));
    await store.refresh();
    store.setDraft('Next thought');
    const exchanges = store.exchanges(), previousState = store.state();
    for (const status of [500, 502, 503]) {
      bridge.sessionChatRead.mockResolvedValueOnce({ ok: false, error: { code: 'http', status, message: 'Backend request failed.' } });
      await vi.advanceTimersByTimeAsync(status === 500 ? 80 : 3000);
      expect(store.error()).toBe('');
      expect(store.loading()).toBe(false);
      expect(store.submissionBlocked()).toBe(false);
      expect(store.exchanges()).toBe(exchanges);
      expect(store.state()).toBe(previousState);
      expect(store.draft()).toBe('Next thought');
    }
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      reset: false, events: [{ type: 'item', item: item('answer', 'assistant', 'Recovered output') }],
    })));
    await vi.advanceTimersByTimeAsync(3000);
    expect(bridge.sessionChatRead.mock.lastCall?.[1].after).toBe('cursor');
    expect(store.exchanges()[0]?.answer).toBe('Recovered output');
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });

  it('allows local writing without reads or sends, then hands off the same draft and view to the saved session', async () => {
    const { store, bridge } = setup(); await settle();
    const draft = new SessionDraft();
    const starting: StartingSession = { id: 'local-draft', scopeId: 'scope', taskId: 1, draft, status: 'creating' };
    const reads = bridge.sessionChatRead.mock.calls.length;
    store.openDraft(starting);
    const revision = store.viewRevision();
    store.setDraft('Written before creation');
    await store.submit({ text: store.draft(), intent: 'send', context: [] });
    expect(store.draft()).toBe('Written before creation'); expect(store.exchanges()).toEqual([]);
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled(); expect(bridge.sessionChatRead).toHaveBeenCalledTimes(reads);
    const read = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockImplementationOnce(() => read.promise);
    TestBed.inject(SessionChatDrafts).adopt({ scopeId: 'scope', taskId: 1, sessionId: 20 }, draft);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 20 }, false);
    expect(store.viewRevision()).toBe(revision); expect(store.starting()).toBe(true);
    store.setDraft('Still writing during hydration');
    read.resolve(ok(page(20))); await settle();
    expect(store.starting()).toBe(false); expect(store.hadStartupDraft()).toBe(true);
    expect(store.draft()).toBe('Still writing during hydration');
    await store.submit({ text: store.draft(), intent: 'send', context: [] });
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith('scope', expect.objectContaining({ sessionId: 20, action: expect.objectContaining({ type: 'send', text: 'Still writing during hydration' }) }));
  });

  it('updates a retained local draft’s scope after same-machine recovery without loading or sending', async () => {
    const { store, bridge, scope } = setup(); await settle();
    const starting: StartingSession = { id: 'local-draft', scopeId: 'scope', taskId: 1, draft: new SessionDraft(), status: 'creating' };
    store.openDraft(starting); store.setDraft('Keep writing through recovery');
    scope.set({ revision: 2, scope: { id: 'next', environment: { kind: 'local' } } });
    store.openDraft({ ...starting, scopeId: 'next', status: 'unknown' });
    expect(store.offline()).toBe(false); expect(store.draft()).toBe('Keep writing through recovery');
    await store.submit({ text: store.draft(), intent: 'send', context: [] });
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });

  it('cancels the old conversation read and rejects its late reply after opening a local draft', async () => {
    const { store, bridge } = setup(); await settle();
    const read = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockImplementationOnce(() => read.promise);
    const refreshing = store.refresh();
    const starting: StartingSession = { id: 'local-draft', scopeId: 'scope', taskId: 1, draft: new SessionDraft(), status: 'creating' };
    store.openDraft(starting); store.setDraft('Safe local writing');
    read.resolve(ok(page(2, { items: [item('late', 'assistant', 'Old conversation')] }))); await refreshing;
    expect(bridge.sessionChatCancel).toHaveBeenCalled();
    expect(store.items()).toEqual([]); expect(store.state()).toBeNull(); expect(store.draft()).toBe('Safe local writing');
    store.openDraft({ ...starting, status: 'failed' });
    expect(store.draft()).toBe('Safe local writing');
  });

  it('reconciles a successful send quietly without replaying it when the following read fails', async () => {
    const { store, bridge } = setup(); await settle();
    const read = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockReturnValueOnce(read.promise);
    await store.submit({ text: 'Delivered prompt', intent: 'send', context: [] });
    expect(store.loading()).toBe(false);
    expect(bridge.sessionChatRead.mock.lastCall?.[1].after).toBe('cursor');
    read.resolve({ ok: false, error: { code: 'http', status: 503, message: 'Backend request failed.' } });
    await settle();
    expect(store.error()).toBe('');
    expect(store.submissionBlocked()).toBe(false);
    expect(store.draft()).toBe('');
    expect(store.exchanges().at(-1)?.prompt).toBe('Delivered prompt');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      reset: false, events: [{ type: 'item', item: item('receipt', 'user', 'Delivered prompt') }],
    })));
    await vi.advanceTimersByTimeAsync(3000);
    expect(store.exchanges().map(exchange => exchange.id)).toEqual(['receipt']);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it('shares an active background read across repeated visibility notifications', async () => {
    const { bridge } = setup(); await settle();
    const read = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockReturnValueOnce(read.promise);
    await vi.advanceTimersByTimeAsync(80);
    for (let i = 0; i < 3; i++) document.dispatchEvent(new Event('visibilitychange'));
    expect(bridge.sessionChatRead).toHaveBeenCalledTimes(2);
    read.resolve(ok(page(2, { reset: false })));
    await settle();
    await vi.advanceTimersByTimeAsync(80);
    expect(bridge.sessionChatRead).toHaveBeenCalledTimes(3);
  });

  it('still exposes missing-chat and rejected-send errors', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce({ ok: false, error: { code: 'http', status: 404, message: 'Missing chat' } });
    await vi.advanceTimersByTimeAsync(80);
    expect(store.error()).toContain('Chat is unavailable');
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'http', status: 400, message: 'The message was rejected.' } });
    await store.submit({ text: 'Rejected prompt', intent: 'send', context: [] });
    expect(store.sendError()).toBe('The message was rejected.');
    expect(store.draft()).toBe('Rejected prompt');
  });

  it("preserves the paired arrival when a saved receipt beats the first painted optimistic turn", async () => {
    const { store, bridge } = setup();
    await settle();
    const sendOrigin = { left: 20, top: 400, at: performance.now() };
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [item("immediate", "user", "Start together"), item("reply", "assistant", "Checking")],
      state: { ...state, phase: "running", canInterrupt: true },
    })));
    await store.submit({ text: "Start together", intent: "send", context: [], sendOrigin });
    await settle();
    // No intermediate exchanges() read or renderer paint before the receipt.
    expect(store.exchanges().at(-1)).toMatchObject({
      id: "immediate", isNew: true, sendOrigin, status: "live",
    });
    const mounted = store.exchanges();
    store.state.set({ ...store.state()!, activity: [{ id: 'background', label: 'Working', detail: 'Other activity' }] });
    expect(store.exchanges()).toBe(mounted);
    expect(store.exchanges().at(-1)?.renderId).toMatch(/^local-/);
    expect(JSON.stringify(bridge.sessionChatCommand.mock.calls)).not.toContain("sendOrigin");
  });

  it('reserves native OpenCode commands for queued delivery while allowing ordinary steering', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      state: { ...state, provider: 'opencode', canSteer: true, queue: [
        { id: 'command', text: '/review check the diagram' }, { id: 'message', text: 'Keep going' },
      ] },
    })));
    await store.refresh();
    store.setDraft('/review current diff');
    expect(store.steeringEnabled()).toBe(false);
    expect(store.queue()[0]?.steerable).toBe(false);
    expect(store.queue()[1]?.steerable).not.toBe(false);
    store.setDraft('Review /tmp/example.txt');
    expect(store.steeringEnabled()).toBe(true);
  });

  it("keeps queue render identities through receipts while actions use durable IDs", async () => {
    const { store, bridge } = setup(); await settle();
    const existing = { id: "existing", text: "Repeat this" };
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: { ...state, queue: [existing] } })));
    await store.refresh();
    await store.submit({ text: "Repeat this", intent: "queue", context: [] });
    const temporaryId = store.queue().at(-1)!.id;
    const receipt = { id: "durable", text: "Repeat this" };
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: { ...state, queue: [existing, receipt] } })));
    await store.refresh();
    expect(store.queue()).toEqual([existing, { ...receipt, renderId: temporaryId }]);
    // Subsequent reads and position changes must retain the same mounted row.
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: { ...state, queue: [receipt, existing] } })));
    await store.refresh();
    expect(store.queue()[0]?.renderId).toBe(temporaryId);
    await store.perform({ type: "cancel-queued", id: store.queue()[0]!.id });
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith("scope", {
      taskId: 1, sessionId: 2, action: { type: "cancel-queued", id: "durable" },
    });
  });

  it.each(["removal", "navigation"] as const)("releases reconciled queue identities after %s", async boundary => {
    const { store, bridge } = setup(); await settle();
    await store.submit({ text: "Follow up", intent: "queue", context: [] });
    const temporaryId = store.queue()[0]!.id;
    const receipt = { id: "durable", text: "Follow up" };
    const received = () => ok(page(2, { state: { ...state, queue: [receipt] } }));
    bridge.sessionChatRead.mockResolvedValueOnce(received());
    await store.refresh();
    expect(store.queue()[0]?.renderId).toBe(temporaryId);
    if (boundary === "removal") {
      bridge.sessionChatRead.mockResolvedValueOnce(ok(page()));
      await store.refresh();
    } else {
      store.open({ scopeId: "scope", taskId: 1, sessionId: 3 }, false);
      await settle();
      store.open({ scopeId: "scope", taskId: 1, sessionId: 2 }, false);
      await settle();
    }
    bridge.sessionChatRead.mockResolvedValueOnce(received());
    await store.refresh();
    expect(store.queue()).toEqual([receipt]);
  });

  it.each(["paging", "navigation"] as const)("releases reconciled turn identities after %s", async boundary => {
    const { store, bridge } = setup({ progressive: false }); await settle();
    const sendOrigin = { left: 20, top: 400, at: performance.now() };
    await store.submit({ text: "Hi", intent: "send", context: [], sendOrigin });
    const temporaryId = store.exchanges().at(-1)!.id;
    const receipt = item("durable", "user", "Hi");
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [receipt] })));
    await store.refresh();
    expect(store.exchanges().at(-1)?.id).toBe("durable");
    expect(store.exchanges().at(-1)?.renderId).toBe(temporaryId);
    expect(store.exchanges().at(-1)?.sendOrigin).toBe(sendOrigin);
    expect(store.exchanges().at(-1)?.isNew).toBe(true);
    if (boundary === "paging") {
      bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
        reset: false,
        events: Array.from({ length: 320 }, (_, i) => ({
          type: "item" as const, item: item(`later-${i}`, i === 0 ? "user" : "system", "Later record"),
        })),
      })));
      await store.refresh();
      expect(store.items().some(item => item.id === "durable")).toBe(false);
    } else {
      store.open({ scopeId: "scope", taskId: 1, sessionId: 3 }, false);
      await settle();
      bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [receipt] })));
      store.open({ scopeId: "scope", taskId: 1, sessionId: 2 }, false);
      await settle();
    }
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [receipt] })));
    await store.refresh();
    expect(store.exchanges().at(-1)?.id).toBe("durable");
    expect(store.exchanges().at(-1)?.renderId).toBeUndefined();
    expect(store.exchanges().at(-1)?.sendOrigin).toBeUndefined();
    expect(store.exchanges().at(-1)?.isNew).toBe(false);
  });
  it('shows session mentions optimistically and restores their durable identities after reopening history', async () => {
    const { store, bridge } = setup(); await settle();
    store.state.update(value => value && ({ ...value, sessionMentions: true }));
    const mention = { id: '12', kind: 'session' as const, label: 'Other work' };
    store.addMention(mention); store.setDraft('Compare');
    const reply = deferred<BackendResult<{ accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(reply.promise);
    const sending = store.submit({ text: 'Compare', intent: 'send', context: [mention] });
    expect(store.exchanges()[0]?.mentions).toEqual([mention]);
    expect(store.mentions()).toEqual([]);
    bridge.sessionChatRead.mockImplementation(async (_scope, input) => ok(page(input.sessionId, {
      items: input.sessionId === 2 ? [item('receipt', 'user', 'Compare', { mentions: [{ sessionId: 12, title: 'Other work' }] })] : [],
    })));
    reply.resolve(ok({ accepted: true })); await sending; await settle();
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false); await settle();
    expect(store.exchanges()).toEqual([]);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 2 }, false); await settle();
    expect(store.exchanges()[0]?.mentions).toEqual([mention]);
    expect(store.exchanges()[0]?.prompt).toBe('Compare');
  });
  it('retains session context on navigation, sends stable identities and restores rejected context to its original draft', async () => {
    const { store, bridge } = setup(); await settle();
    store.state.update(value => value && ({ ...value, sessionMentions: true }));
    const mention = { id: '12', kind: 'session' as const, label: 'Same title' };
    store.addMention(mention); store.addMention(mention);
    store.setDraft('Review @Same title');
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false); await settle();
    expect(store.mentions()).toEqual([]);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 2 }, false); await settle();
    store.state.update(value => value && ({ ...value, sessionMentions: true }));
    expect(store.mentions()).toEqual([mention]);
    const reply = deferred<BackendResult<{ accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(reply.promise);
    const sending = store.submit({ text: store.draft(), intent: 'send', context: [mention] });
    expect(store.mentions()).toEqual([]);
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith('scope', expect.objectContaining({ action: expect.objectContaining({ type: 'send', sessionIds: [12], text: 'Review @Same title' }) }));
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false); await settle();
    reply.resolve({ ok: false, error: { code: 'http', message: 'Session was removed' } }); await sending;
    expect(store.mentions()).toEqual([]);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 2 }, false); await settle();
    expect(store.mentions()).toEqual([mention]);
    expect(store.draft()).toBe('Review @Same title');
    store.removeMention('12'); expect(store.mentions()).toEqual([]);
  });
  it('retains element identity and image association through uncertain queue delivery without replaying', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: { ...state, browserElements: true, attachments: true } }))); await store.refresh();
    const drafts = TestBed.inject(SessionChatDrafts), entry = drafts.entry({ scopeId: 'scope', taskId: 1, sessionId: 2 });
    const reference = { version: 1 as const, id: '11111111-1111-4111-8111-111111111111', label: 'button · Save', tag: 'button', selector: 'button', frames: [], page: 'https://example.com/checkout', tabId: 'tab-1', documentId: 'document-1', capturedAt: '2026-11-09T10:00:00Z', target: { x: 20, y: 30, width: 80, height: 30 }, crop: { x: 0, y: 0, width: 148, height: 108 }, image: { width: 148, height: 108, scale: 1 } };
    const file = { id: 'image-1', name: 'element.jpg', path: '/stored/element.jpg', kind: 'image' as const, status: 'ready' as const, element: reference, marker: 1, file: new File(['image'], 'element.jpg') };
    entry.files.set([file]);
    const before = bridge.sessionChatCommand.mock.calls.length;
    await store.submit({ text: 'Align ❶ with ❷', intent: 'queue', context: [] });
    expect(store.error()).toContain('❷ doesn’t match an element');
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(before);
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Check delivery' } });
    await store.submit({ text: 'Align ❶', intent: 'queue', context: [] });
    const action = bridge.sessionChatCommand.mock.calls.at(-1)?.[1].action;
    if (action?.type !== 'send') throw new Error('Missing send');
    expect(action.text.startsWith('Align ❶\n\n<elevenex_browser_elements_v1>')).toBe(true);
    expect(action.text).toContain('"marker":"❶"');
    expect(parseBrowserElements(action.text).elements[0]).toMatchObject({ marker: 1, attachment: 'element.jpg', imageIndex: 1, reference: { id: reference.id } });
    expect(entry.delivery()?.files?.[0]?.element?.id).toBe(reference.id);
    expect(store.delivery()?.checking).toBe(true);
    const writes = bridge.sessionChatCommand.mock.calls.length;
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false); await settle();
    expect(drafts.entry({ scopeId: 'scope', taskId: 1, sessionId: 3 }).files()).toHaveLength(0);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 2 }, false); await settle();
    expect(store.delivery()?.checking).toBe(true); expect(entry.delivery()?.files?.[0]?.element).toEqual(reference);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(writes);
  });

  it("shows files-only prompts immediately and restores attachments to their original session after a rejected send", async () => {
    const { store, bridge } = setup();
    await settle();
    const drafts = TestBed.inject(SessionChatDrafts);
    const entry = drafts.entry({ scopeId: 'scope', taskId: 1, sessionId: 2 });
    const file = { id: 'attachment', path: '/stored/notes.txt', name: 'notes.txt', kind: 'file' as const, status: 'ready' as const, file: new File(['notes'], 'notes.txt') };
    entry.files.set([file]);
    const write = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(write.promise);
    const sending = store.submit({ text: '', intent: 'send', context: [] });
    expect(store.exchanges().at(-1)?.attachments?.[0]?.name).toBe('notes.txt');
    expect(store.exchanges().at(-1)?.prompt).toBe('');
    expect(entry.files()).toEqual([]);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false);
    await settle();
    write.resolve({ ok: false, error: { code: 'http', status: 400, message: 'Rejected' } });
    await sending;
    expect(entry.files()).toEqual([file]);
    expect(drafts.entry({ scopeId: 'scope', taskId: 1, sessionId: 3 }).files()).toEqual([]);
  });

  it("cancels old reads and rejects late same-scope replies after session navigation", async () => {
    const { store, bridge } = setup();
    await settle();
    const old = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockReturnValueOnce(old.promise);
    await vi.advanceTimersByTimeAsync(80);
    store.open({ scopeId: "scope", taskId: 1, sessionId: 3 }, false);
    await settle();
    old.resolve(ok(page(2, { items: [item("old", "user", "Old session")] })));
    await settle();
    expect(store.items()).toEqual([]);
    expect(bridge.sessionChatCancel).toHaveBeenCalled();
    TestBed.resetTestingModule();
    const calls = bridge.sessionChatRead.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    expect(bridge.sessionChatRead).toHaveBeenCalledTimes(calls);
  });
  it("shows sends immediately, keeps typing responsive, and restores rejected text without overwriting a new draft", async () => {
    const { store, bridge } = setup();
    await settle();
    const write = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(write.promise);
    store.setDraft("Original");
    const sendOrigin = { left: 20, top: 400, at: performance.now() };
    const sending = store.submit({
      text: "Original",
      sendOrigin,
      intent: "send",
      context: [],
    });
    expect(store.exchanges().at(-1)?.prompt).toBe("Original");
    expect(store.exchanges().at(-1)?.sendOrigin).toBe(sendOrigin);
    expect(JSON.stringify(bridge.sessionChatCommand.mock.calls)).not.toContain("sendOrigin");
    expect(store.draft()).toBe("");
    store.setDraft("Next thought");
    write.resolve({
      ok: false,
      error: { code: "http", status: 400, message: "Rejected" },
    });
    await sending;
    expect(store.draft()).toBe("Original\n\nNext thought");
    expect(store.exchanges()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])("uses confirmed delivery when a command reply is lost (queue=%s)", async (queue) => {
    const { store, bridge } = setup();
    await settle();
    const write = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(write.promise);
    const sending = store.submit({ text: "Do the work", intent: queue ? "queue" : "send", context: [] });
    store.setDraft("Next thought");
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, queue
      ? { state: { ...state, queue: [{ id: "queued", text: "Do the work" }] } }
      : { items: [item("delivered", "user", "Do the work")] })));
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'accepted' }));
    await store.refresh();
    TestBed.tick(); await settle();
    write.resolve({ ok: false, error: { code: "outcome-unknown", message: "Check delivery" } });
    await sending;
    expect(store.delivery()).toBeNull();
    expect(store.error()).toBe("");
    expect(store.busy()).toBe("");
    expect(store.draft()).toBe("Next thought");
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('checks the exact request after a lost reply and keeps a newer draft (queue=%s)', async queue => {
    const { store, bridge } = setup(); await settle();
    const repeated = item('old-prompt', 'user', 'Repeat this');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [repeated] })));
    await store.refresh();
    const receipt = deferred<Awaited<ReturnType<BackendApi['sessionChatDelivery']>>>();
    bridge.sessionChatDelivery.mockReturnValueOnce(receipt.promise);
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'timeout', message: 'Timed out' } });
    await store.submit({ text: 'Repeat this', intent: queue ? 'queue' : 'send', context: [] });
    store.setDraft('Next message');
    TestBed.tick(); await settle();
    const command = bridge.sessionChatCommand.mock.lastCall![1];
    expect(bridge.sessionChatDelivery).toHaveBeenCalledWith('scope', expect.objectContaining({
      taskId: 1, sessionId: 2, deliveryId: command.deliveryId,
    }));
    expect(store.delivery()?.checking).toBe(true);
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [
      repeated, item('new-prompt', 'user', 'Repeat this.'), item('reply', 'assistant', 'Done'),
    ] })));
    await store.refresh();
    expect(store.delivery()).not.toBeNull();
    receipt.resolve(ok({ taskId: 1, sessionId: 2, deliveryId: command.deliveryId ?? '', status: 'accepted' }));
    await settle();
    expect(store.delivery()).toBeNull();
    expect(store.draft()).toBe('Next message');
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it('checks an interrupted send on reopen and restores only a definitively rejected submission', async () => {
    const localDrafts = localDraftBridge();
    const deliveryId = crypto.randomUUID();
    await localDrafts.sessionChatDraftSave({ kind: 'local' }, 'test-machine', {
      target: { taskId: 1, sessionId: 2 }, draft: { text: 'New writing', pending: { id: deliveryId, text: 'Original message' } },
    });
    const { store, bridge } = setup({ localDrafts, scopeId: 'relaunched' });
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'failed' }));
    await settle(); TestBed.tick(); await settle();
    expect(bridge.sessionChatDelivery).toHaveBeenCalledWith('relaunched', expect.objectContaining({ deliveryId }));
    expect(store.delivery()).toBeNull();
    expect(store.draft()).toBe('New writing');
    expect(store.retained()).toEqual([{ id: deliveryId, text: 'Original message', rejected: true }]);
    store.removeRetained(deliveryId, true);
    expect(store.draft()).toBe('Original message\n\nNew writing');
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });

  it('rechecks a lost send only against the recovered scope and discards the old read', async () => {
    const { store, bridge, scope } = setup(); await settle();
    const earlier = deferred<Awaited<ReturnType<BackendApi['sessionChatDelivery']>>>();
    bridge.sessionChatDelivery.mockReturnValueOnce(earlier.promise);
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await store.submit({ text: 'Sent once', intent: 'send', context: [] });
    TestBed.tick(); await settle();
    const input = bridge.sessionChatDelivery.mock.lastCall![1];
    scope.set({ revision: 2, scope: null }); TestBed.tick();
    expect(bridge.sessionChatCancel).toHaveBeenCalledWith('scope', input.requestId);
    earlier.resolve(ok({ ...input, status: 'failed' }));
    const next = { taskId: 1, sessionId: 2, scopeId: 'recovered' };
    TestBed.inject(SessionChatDrafts).rebind('scope', next.scopeId);
    scope.set({ revision: 3, scope: { id: next.scopeId, environment: { kind: 'local' } } });
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'accepted' }));
    store.open(next, false); TestBed.tick(); await settle();
    expect(bridge.sessionChatDelivery).toHaveBeenLastCalledWith(next.scopeId, expect.objectContaining({ deliveryId: input.deliveryId }));
    expect(store.delivery()).toBeNull();
    expect(store.draft()).toBe('');
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps delivery uncertain when only running state and assistant output are observed", async () => {
    const { store, bridge } = setup();
    await settle();
    const write = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(write.promise);
    const sending = store.submit({ text: "Do the work", intent: "send", context: [] });
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      state: { ...state, phase: "running", canInterrupt: true },
      items: [item("output", "assistant", "Already working")],
    })));
    await store.refresh();
    write.resolve({ ok: false, error: { code: "outcome-unknown", message: "Check delivery" } });
    await sending;
    expect(store.delivery()?.checking).toBe(true);
    expect(store.draft()).toBe("");
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it('releases the composer after bounded checks and reconciles a late receipt without replaying', async () => {
    const { store, bridge } = setup(); await settle();
    let accepted = false;
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: accepted ? 'accepted' : null }));
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await store.submit({ text: 'Earlier message', intent: 'send', context: [] });
    const deliveryId = bridge.sessionChatCommand.mock.lastCall?.[1].deliveryId;
    store.setDraft('New writing');
    TestBed.tick(); await settle();
    expect(store.submissionBlocked()).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    TestBed.tick(); await settle();
    expect(store.retained()).toEqual([expect.objectContaining({ id: deliveryId, text: 'Earlier message' })]);
    expect(store.submissionBlocked()).toBe(false);
    store.removeRetained(deliveryId ?? null, true);
    expect(store.draft()).toBe('New writing');
    await store.submit({ text: store.draft(), intent: 'send', context: [] });
    expect(bridge.sessionChatCommand.mock.calls.map(([, input]) => input.action))
      .toEqual([expect.objectContaining({ text: 'Earlier message' }), expect.objectContaining({ text: 'New writing' })]);
    accepted = true;
    await vi.advanceTimersByTimeAsync(12000);
    expect(store.retained()).toEqual([]);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(2);
  });

  it('keeps the sent bubble in the chat while a slow engine confirms it, with no saved-message notice', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'pending' }));
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await store.submit({ text: 'A slow cold start', intent: 'send', context: [] });
    const shown = () => store.exchanges().some(exchange => JSON.stringify(exchange).includes('A slow cold start'));
    for (let elapsed = 0; elapsed < 60; elapsed++) {
      TestBed.tick(); await settle();
      expect(shown()).toBe(true);
      expect(store.visibleRetained()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(store.submissionBlocked()).toBe(false);
    // Even with no settlement hint, the slow follow-up read reconciles it.
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'accepted' }));
    await vi.advanceTimersByTimeAsync(15_000); TestBed.tick(); await settle();
    expect(store.retained()).toEqual([]);
    expect(shown()).toBe(true);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it('replaces the bubble with a saved copy only once delivery stays unconfirmed', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'unconfirmed' }));
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await store.submit({ text: 'Lost in a crash', intent: 'send', context: [] });
    for (let i = 0; i < 3; i++) { TestBed.tick(); await settle(); }
    expect(store.visibleRetained()).toEqual([expect.objectContaining({ text: 'Lost in a crash' })]);
    expect(store.running()).toBe(false);
    store.removeRetained(store.visibleRetained()[0]!.id, true);
    expect(store.draft()).toBe('Lost in a crash');
  });

  it('drops a saved copy once the same message is in the conversation', async () => {
    const localDrafts = localDraftBridge();
    await localDrafts.sessionChatDraftSave({ kind: 'local' }, 'test-machine', {
      target: { taskId: 1, sessionId: 2 },
      draft: { text: '', retained: [{ id: crypto.randomUUID(), text: 'Speed up the build ' }, { id: crypto.randomUUID(), text: 'Still missing' }] },
    });
    const { store, bridge } = setup({ localDrafts });
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'unconfirmed' }));
    bridge.sessionChatRead.mockResolvedValue(ok(page(2, { items: [
      item('prompt', 'user', 'Speed up the build'), item('reply', 'assistant', 'Working on it'),
    ] })));
    for (let i = 0; i < 4; i++) { await settle(); TestBed.tick(); }
    await store.refresh();
    for (let i = 0; i < 3; i++) { TestBed.tick(); await settle(); }
    expect(store.visibleRetained()).toEqual([expect.objectContaining({ text: 'Still missing' })]);
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });

  it('does not mistake an earlier identical message for an unconfirmed one', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValue(ok(page(2, { items: [item('old', 'user', 'continue'), item('reply', 'assistant', 'Done')] })));
    await store.refresh();
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'unconfirmed' }));
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await store.submit({ text: 'continue', intent: 'send', context: [] });
    for (let i = 0; i < 4; i++) { TestBed.tick(); await settle(); }
    expect(store.visibleRetained()).toEqual([expect.objectContaining({ text: 'continue' })]);
  });

  it('keeps a positively pending receipt out of the uncertainty UI after the foreground window', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'pending' }));
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await store.submit({ text: 'Still in handoff', intent: 'send', context: [] });
    const deliveryId = bridge.sessionChatCommand.mock.lastCall?.[1].deliveryId;
    TestBed.tick(); await settle();
    await vi.advanceTimersByTimeAsync(6000); TestBed.tick(); await settle();
    expect(store.retained()).toHaveLength(1);
    expect(store.visibleRetained()).toHaveLength(0);
    expect(store.submissionBlocked()).toBe(false);
    bridge.sessionChatDelivery.mockImplementation(async (_scope, input) => ok({ ...input, status: 'unconfirmed' }));
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: { ...state, settledDeliveryId: deliveryId } })));
    await store.refresh(); await settle();
    expect(store.visibleRetained()).toHaveLength(1);
    expect(store.submissionBlocked()).toBe(false);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it('wakes a parked message only for its exact settled ID and verifies the outcome by reading the ledger', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await store.submit({ text: 'Park this send', intent: 'send', context: [] });
    TestBed.tick(); await settle(); TestBed.tick(); await settle();
    const deliveryId = bridge.sessionChatCommand.mock.lastCall?.[1].deliveryId;
    expect(store.retained()).toHaveLength(1);
    const reads = bridge.sessionChatDelivery.mock.calls.length;
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: { ...state, settledDeliveryId: crypto.randomUUID() } })));
    await store.refresh();
    expect(bridge.sessionChatDelivery).toHaveBeenCalledTimes(reads);
    bridge.sessionChatDelivery.mockImplementationOnce(async (_scope, input) => ok({ ...input, status: 'accepted' }));
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: { ...state, settledDeliveryId: deliveryId } })));
    await store.refresh(); await settle();
    expect(bridge.sessionChatDelivery).toHaveBeenCalledTimes(reads + 1);
    expect(store.retained()).toEqual([]);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it("rejects old backend scopes before dispatching a mutation", async () => {
    const { store, bridge, scope } = setup();
    await settle();
    scope.set({
      revision: 2,
      scope: { id: "other", environment: { kind: "local" } },
    });
    await store.submit({ text: "Wrong backend", intent: "send", context: [] });
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    expect(store.draft()).toBe("Wrong backend");
  });
  it("distinguishes queue from steering and removes optimistic prompts after authoritative delivery", async () => {
    const { store, bridge } = setup();
    await settle();
    await store.submit({ text: "Wait for me", intent: "queue", context: [] });
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith("scope", {
      taskId: 1,
      sessionId: 2,
      deliveryId: expect.any(String),
      action: { type: "send", text: "Wait for me", queue: true },
    });
    await store.submit({
      text: "Change direction",
      intent: "steer",
      context: [],
    });
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith("scope", {
      taskId: 1,
      sessionId: 2,
      deliveryId: expect.any(String),
      action: { type: "send", text: "Change direction", queue: false },
    });
    bridge.sessionChatRead.mockResolvedValueOnce(
      ok(page(2, { items: [item("server-id", "user", "Change direction")] })),
    );
    await store.refresh();
    expect(
      store
        .exchanges()
        .filter((exchange) => exchange.prompt === "Change direction"),
    ).toHaveLength(1);
  });
  it("stitches older pages into the chat without pausing live state or losing the draft", async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: "latest", next: null, items: [item("latest", "user", "Latest")] })));
    await store.refresh(); store.setDraft("A draft");
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { next: "earlier", items: [item("earlier", "user", "Earlier")] })));
    await store.older();
    expect(store.items().map(item => item.id)).toEqual(["earlier", "latest"]);
    const calls = bridge.sessionChatRead.mock.calls.length;
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: false, next: null, state: { ...state, phase: "running" } })));
    await vi.advanceTimersByTimeAsync(80);
    expect(bridge.sessionChatRead.mock.calls.length).toBeGreaterThan(calls);
    expect(store.state()?.phase).toBe("running"); expect(store.draft()).toBe("A draft");
  });
  it('keeps leading context before an optimistic prompt while its command is pending', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { leadingPrompt: item('old-user', 'user', 'Earlier request'),
      items: [item('old-answer', 'assistant', 'Earlier answer')] })));
    await store.refresh();
    const command = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockImplementationOnce(() => command.promise);
    const submission = store.submit({ text: 'Next request', intent: 'send', context: [] });
    await settle();
    expect(store.exchanges().map(exchange => exchange.prompt)).toEqual(['Earlier request', 'Next request']);
    expect(store.exchanges()[0]?.answer).toBe('Earlier answer');
    command.resolve(ok({ accepted: true })); await submission;
  });

  it('keeps a distant prompt as context when its start is unavailable, and hydrates it on retry', async () => {
    const { store, bridge } = setup(); await settle();
    const prompt = item('prompt-context', 'user', 'Keep this prompt above the reply');
    const history = Array.from({ length: 800 }, (_, i) => item(String(i), 'assistant', `Message ${i}`));
    bridge.sessionChatRead.mockImplementation(async (_scope, input) => {
      const from = input.following ? Number(input.following) + 1 : Math.max(0, Number(input.before ?? history.length) - 80);
      const end = Math.min(history.length, from + 80);
      return ok(page(2, { leadingPrompt: prompt, items: history.slice(from, end), before: from ? String(from) : null, next: end < history.length ? String(end - 1) : null }));
    });
    await store.refresh();
    const assertContext = () => {
      expect(store.items().some(item => item.id === prompt.id)).toBe(false);
      expect(store.exchanges()[0]?.id).toBe(prompt.id);
      expect(store.exchanges()[0]?.prompt).toBe(prompt.text);
      expect(store.exchanges()[0]?.isNew).toBe(false);
      expect(store.items().length).toBeLessThanOrEqual(320);
    };
    assertContext();
    for (let i = 0; i < 6; i++) { await store.older(); assertContext(); }
    while (store.next()) { await store.newer(); assertContext(); }
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false); await settle();
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 2 }, false);
    await vi.waitFor(assertContext);
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: false, events: [
      { type: 'item', item: item('800', 'assistant', 'Live continuation') },
    ] })));
    await vi.advanceTimersByTimeAsync(80); assertContext();
    expect(store.items().at(-1)?.id).toBe('800');
    expect(store.turnHistoryError()).toContain('could not be loaded');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [prompt, ...history.slice(0, 79)] })));
    await store.refresh();
    expect(store.leadingPrompt()).toBeNull();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: false,
      events: history.slice(79, 399).map(item => ({ type: 'item', item })),
    })));
    await vi.advanceTimersByTimeAsync(80);
    expect(store.items()).toEqual([prompt, ...history.slice(0, 399)]);
    expect(store.leadingPrompt()).toBeNull();
    expect(store.turnHistoryError()).toBe('');
  });

  it('reconciles Claude thought and answer blocks with split saved history after streaming', async () => {
    const { store, bridge } = setup();
    await settle();
    const prompt = item('prompt', 'user', 'What changed?');
    const thought = item('msg_response:0', 'thinking', 'Check the result.');
    const answer = item('msg_response:1', 'assistant', 'The change is ready');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [prompt, thought, answer],
      state: { ...state, provider: 'claude', phase: 'running' },
    })));
    await store.refresh();
    expect(store.exchanges()[0]?.answerId).toBe(answer.id);

    const savedAnswer = { ...answer, id: 'msg_response:assistant:0', text: 'The change is ready.' };
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [prompt, { ...thought, id: 'msg_response:thinking:0' }, savedAnswer],
      state: { ...state, provider: 'claude' },
    })));
    await vi.advanceTimersByTimeAsync(80);
    const [exchange] = store.exchanges();
    expect(exchange?.status).toBe('done');
    expect(exchange?.answer).toBe(savedAnswer.text);
    expect(exchange?.answerId).toBe(answer.id);
    expect(exchange?.steps.map(step => [step.id, step.kind, step.text])).toEqual([
      [thought.id, 'think', thought.text],
    ]);
    expect(store.items().map(row => row.id)).toEqual([prompt.id, 'msg_response:thinking:0', savedAnswer.id]);
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: false, state: { ...state, provider: 'claude' } })));
    await vi.advanceTimersByTimeAsync(80);
    expect(store.exchanges()[0]?.answerId).toBe(answer.id);
  });

  it.each([false, true])('treats resets as authoritative when reopening from cache = %s', async cached => {
    const prompt = item('u1', 'user', 'Keep this question');
    const answer = item('a1', 'assistant', 'Keep this answer');
    const { store, bridge } = setup({ initial: Promise.resolve(ok(page(2, { items: [
      prompt, answer, item('u2', 'user', 'Removed by rewind'), item('a2', 'assistant', 'Obsolete reply'),
    ] }))) });
    await settle();
    const selection = { scopeId: 'scope', taskId: 1, sessionId: 2 };
    if (cached) {
      store.open({ ...selection, sessionId: 3 }, false);
      await settle();
    }
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [prompt, answer], cursor: 'after-rewind', next: null })));
    if (cached) { store.open(selection, false); await settle(); }
    else await vi.advanceTimersByTimeAsync(80);
    expect(store.items().map(row => row.id)).toEqual(['u1', 'a1']);
    expect(store.historical()).toBe(false);

    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [], cursor: 'empty-rewind', next: null })));
    await vi.advanceTimersByTimeAsync(80);
    expect(store.items()).toEqual([]);
    expect(store.historical()).toBe(false);
  });

  it('reconciles an edited conversation without consuming the independent composer draft', async () => {
    const earlier = item('early', 'user', 'Keep the preceding turn');
    const prompt = item('edit', 'user', 'Original wording', { editable: true });
    const reply = item('reply', 'assistant', 'Old reply');
    const { store, bridge } = setup({ initial: Promise.resolve(ok(page(2, { items: [earlier, prompt, reply] }))) });
    await settle();
    store.setDraft('A different unsent request');
    expect(store.exchanges().at(-1)?.promptEditable).toBe(true);
    const target = { scopeId: 'scope', taskId: 1, sessionId: 2 }, revision = 'a'.repeat(64);
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [earlier, item('revised', 'user', 'Revised wording', { editable: true })],
      state: { ...state, historyRewrite: 'rewound' },
    })));
    await expect(store.editPrompt(target, prompt.id, revision, 'Revised wording')).resolves.toBe(true);
    expect(bridge.sessionChatCommand).toHaveBeenCalledExactlyOnceWith('scope', {
      taskId: 1, sessionId: 2, action: { type: 'edit-prompt', itemId: prompt.id, revision, text: 'Revised wording' },
    });
    expect(store.exchanges().map(exchange => exchange.prompt)).toEqual(['Keep the preceding turn', 'Revised wording']);
    expect(store.draft()).toBe('A different unsent request');
    expect(store.busy()).toBe('');
  });

  it.each(['outcome-unknown', 'timeout', 'stale-scope'] as const)(
    'refreshes live controls automatically after %s without touching the draft', async code => {
      const { store, bridge } = setup(); await settle();
      store.setDraft('Independent writing');
      const read = deferred<BackendResult<SessionChatPage>>();
      bridge.sessionChatRead.mockReturnValueOnce(read.promise);
      bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code, message: 'Check delivery' } });
      await store.perform({ type: 'plan', enabled: true });
      expect(store.error()).toBe('');
      expect(store.submissionBlocked()).toBe(true);
      expect(bridge.sessionChatRead.mock.lastCall?.[1].after).toBeUndefined();
      read.resolve(ok(page(2, { state: { ...state, plan: true } })));
      await settle();
      expect(store.state()?.plan).toBe(true);
      expect(store.draft()).toBe('Independent writing');
      expect(store.submissionBlocked()).toBe(false);
      expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
    },
  );

  it('requests a fresh snapshot after a lost reply while hidden and ignores the old stream', async () => {
    const { store, bridge, minimize, receive } = setup({ stream: true });
    receive(0, { type: 'page', delivery: 1, page: page() });
    const reply = deferred<BackendResult<{ accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(reply.promise);
    const stop = store.perform({ type: 'stop' });
    minimize(true);
    reply.resolve({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await stop;
    minimize(false); await settle();
    expect(bridge.sessionChatWatch.mock.lastCall?.[1].after).toBeUndefined();
    receive(0, { type: 'page', delivery: 2, page: page() });
    expect(store.submissionBlocked()).toBe(true);
    receive(1, { type: 'page', delivery: 1, page: page() });
    expect(store.submissionBlocked()).toBe(false);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it('tracks an overlapping stop independently through a round trip to another chat', async () => {
    const { store, bridge } = setup(); await settle();
    const update = deferred<BackendResult<{ accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(update.promise);
    const pending = store.perform({ type: 'plan', enabled: true });
    await store.perform({ type: 'stop' });
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false); await settle();
    expect(store.busy()).toBe('');
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 2 }, false); await settle();
    expect(store.busy()).toBe('plan');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: { ...state, plan: true } })));
    update.resolve({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await pending; await settle();
    expect(store.busy()).toBe('');
    expect(store.state()?.plan).toBe(true);
    expect(store.error()).toBe('');
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(2);
  });

  it('blocks edits from stale scopes and reconciles unknown outcomes without replaying the command', async () => {
    const { store, bridge } = setup(); await settle();
    const target = { scopeId: 'scope', taskId: 1, sessionId: 2 };
    await expect(store.editPrompt({ ...target, scopeId: 'old' }, 'prompt', 'a'.repeat(64), 'Updated')).resolves.toBe(false);
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    bridge.sessionChatCommand.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Check the conversation.' } });
    await expect(store.editPrompt(target, 'prompt', 'a'.repeat(64), 'Updated')).resolves.toBe(false);
    await settle();
    expect(store.promptEditError()?.interrupted).toBe(true);
    expect(store.error()).toBe('');
    expect(store.submissionBlocked()).toBe(false);
    expect(bridge.sessionChatRead).toHaveBeenCalledTimes(2);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it.each(['poll', 'refresh'] as const)('keeps a verified contiguous prefix when a bounded %s cuts through it', async cause => {
    const prompt = item('u', 'user', 'Prompt');
    const older = item('work', 'system', 'Previous work');
    const kept = item('answer', 'assistant', 'Reply');
    const { store, bridge } = setup({ initial: Promise.resolve(ok(page(2, { items: [
      prompt, older, kept, item('obsolete', 'user', 'Removed suffix'),
    ] }))) });
    await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [kept], before: kept.id, leadingPrompt: prompt })));
    if (cause === 'refresh') await store.refresh();
    else await vi.advanceTimersByTimeAsync(80);
    expect(store.items()).toEqual([prompt, older, kept]);
    expect(store.before()).toBeNull();
  });

  it('takes the new prompt context when a reset changes the owner of an overlapping row', async () => {
    const oldPrompt = item('old-prompt', 'user', 'Original prompt');
    const newPrompt = item('new-prompt', 'user', 'Edited prompt');
    const answer = item('answer', 'assistant', 'Reply');
    const { store, bridge } = setup({ initial: Promise.resolve(ok(page(2, { items: [oldPrompt, answer] }))) });
    await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [answer], before: answer.id, leadingPrompt: newPrompt,
    })));
    await vi.advanceTimersByTimeAsync(80);
    expect(store.items()).toEqual([answer]);
    expect(store.exchanges()[0]?.prompt).toBe('Edited prompt');
  });

  it('uses the reset position for a record that also appeared in the loaded prefix', async () => {
    const prompt = item('prompt', 'user', 'Check the notes');
    const patch = item('patch', 'tool_use', '', { toolId: 'patch', toolKind: 'file_changes' });
    const progress = item('progress', 'assistant', 'Checking.');
    const { store, bridge } = setup({ initial: Promise.resolve(ok(page(2, { items: [prompt, patch, progress] }))) });
    await settle();
    const receipt = item('receipt', 'tool_result', 'Updated', { toolId: 'patch' });
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [progress, patch, receipt], before: progress.id, leadingPrompt: { ...prompt, editable: true },
    })));
    await store.refresh();
    expect(store.items().map(item => item.id)).toEqual(['prompt', 'progress', 'patch', 'receipt']);
    expect(store.exchanges()).toHaveLength(1);
    expect(store.exchanges()[0]?.steps.map(step => step.id)).toEqual(['patch']);
  });

  it('discards a page read across a history rewrite and opens the new authoritative tail', async () => {
    const prompt = item('prompt', 'user', 'Current prompt');
    const reply = item('reply', 'assistant', 'Current reply');
    const { store, bridge } = setup({ initial: Promise.resolve(ok(page(2, { items: [prompt, reply], before: prompt.id }))) });
    await settle();
    const rewritten = { ...state, historyRewrite: 'edited-transcript' };
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [item('stale', 'user', 'Stale page')], state: rewritten,
    })));
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [reply], before: reply.id, leadingPrompt: null, state: rewritten,
    })));
    await store.older();
    expect(store.items()).toEqual([reply]);
    expect(store.exchanges().map(exchange => exchange.answer)).toEqual(['Current reply']);
    expect(store.exchanges().map(exchange => exchange.prompt)).toEqual(['']);
  });

  it('retains a reconciled turn identity when only its compact context remains visible', async () => {
    const { store, bridge } = setup(); await settle();
    await store.submit({ text: 'Hi', intent: 'send', context: [] });
    const temporaryId = store.exchanges().at(-1)!.id;
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: 'receipt', items: [
      item('receipt', 'user', 'Hi'),
      ...Array.from({ length: 318 }, (_, i) => item(`work-${i}`, 'system', 'Work')),
      item('answer', 'assistant', 'Done'),
    ] })));
    await store.refresh();
    for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
      bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: `older-${pageIndex}`, items:
        Array.from({ length: 80 }, (_, i) => item(`older-${pageIndex}-${i}`, 'system', 'Earlier work')),
      })));
      await store.older();
    }
    expect(store.items().some(item => item.id === 'receipt')).toBe(false);
    expect(store.exchanges().at(-1)?.renderId).toBe(temporaryId);
    expect(store.exchanges().at(-1)?.answer).toBe('Done');
  });

  it('keeps collapsed replies, media and outcomes while hidden work leaves the raw window', async () => {
    const { store, bridge } = setup(); await settle();
    const first = item('prompt', 'user', 'Original request');
    const answer = item('final', 'assistant', 'The finished answer');
    const media = item('image', 'tool_result', '', { media: [{ id: 'image', path: '/capture.png', caption: 'Capture', inline: true }] });
    const outcome = item('outcome', 'system', '', { changes: { total: 1, files: [{ path: 'fix.ts', status: 'M', add: 2, del: 1 }] } });
    const history = [first, ...Array.from({ length: 1000 }, (_, i) => item(String(i), i % 30 ? 'system' : 'assistant', `Progress ${i}`)), media, answer, outcome];
    bridge.sessionChatRead.mockImplementation(async (_scope, input) => {
      const from = input.following ? history.findIndex(item => item.id === input.following) + 1
        : Math.max(0, (input.before ? history.findIndex(item => item.id === input.before) : history.length) - 80);
      const end = Math.min(history.length, from + 80);
      return ok(page(2, { leadingPrompt: from ? first : null, items: history.slice(from, end),
        before: from ? history[from]!.id : null, next: end < history.length ? history[end - 1]!.id : null }));
    });
    await store.refresh();
    const original = store.exchanges()[0]!;
    const preview = original.steps.find(step => step.id === media.id)?.media;
    expect(preview).toEqual([{ path: '/capture.png', caption: 'Capture' }]);
    for (let i = 0; i < 11; i++) {
      await store.older();
      const exchange = store.exchanges()[0]!;
      expect(exchange.answerId).toBe('final');
      expect(exchange.answer).toBe(original.answer);
      expect(exchange.steps.find(step => step.id === media.id)?.media).toEqual(preview);
      expect(exchange.files).toEqual(original.files);
      expect(store.items().length).toBeLessThanOrEqual(320);
    }
    while (store.next()) {
      await store.newer();
      expect(store.exchanges()[0]?.answer).toBe(original.answer);
      expect(store.items().length).toBeLessThanOrEqual(320);
    }
    // Context belongs to this reading window, never an explicit replacement or
    // another session, and cannot duplicate replies when raw pages catch up.
    expect(store.exchanges()[0]?.answer?.match(/finished answer/g)).toHaveLength(1);
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [first, item('replacement', 'assistant', 'Replaced history')] })));
    await store.refresh();
    expect(store.exchanges()[0]?.answer).toBe('Replaced history');
  });

  it('prefetches without evicting the live end and keeps an explicitly paged slice of the active turn working', async () => {
    const active = { ...state, phase: 'running', activePromptId: 'prompt', canInterrupt: true } as const;
    const prompt = item('prompt', 'user', 'Check the full suite');
    const progress = item('progress', 'assistant', 'Checking the suite…', { assistantPhase: 'commentary' });
    const before = 'step-0';
    const latest = [
      ...Array.from({ length: 319 }, (_, index) => item(`step-${index}`, 'thinking', `Check ${index}`)),
      progress,
    ];
    const previous = item('previous', 'user', 'An earlier request');
    const earlierAnswer = item('earlier-answer', 'assistant', 'Done.');
    const older = page(2, { state: active, items: [previous, earlierAnswer] });
    const { store, bridge } = setup({ progressive: false, initial: Promise.resolve(ok(page(2, {
      state: active, before, next: null, leadingPrompt: prompt, items: latest,
    }))) });
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { state: active, items: [previous, earlierAnswer, prompt] })));
    await vi.waitFor(() => expect(store.loading()).toBe(false));
    expect(store.exchanges().at(-1)).toMatchObject({ id: prompt.id, status: 'live', streaming: true });

    bridge.sessionChatRead.mockResolvedValueOnce(ok(older));
    await store.older('prefetch');
    expect(store.historical()).toBe(false);
    expect(store.before()).toBe(prompt.id);
    expect(store.items()).toEqual([prompt, ...latest]);

    bridge.sessionChatRead.mockResolvedValueOnce(ok(older));
    await store.older('reader');
    expect(store.historical()).toBe(true);
    expect(store.items()).toHaveLength(320);
    expect(store.exchanges().map(({ id, status }) => [id, status])).toEqual([[previous.id, 'done'], [prompt.id, 'live']]);
    expect(store.exchanges().at(-1)).toMatchObject({ answer: progress.text, streaming: false });

    const final = item('final', 'assistant', 'The full suite passed.', { assistantPhase: 'final' });
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [progress, final], leadingPrompt: prompt })));
    await store.refresh();
    expect(store.exchanges().at(-1)).toMatchObject({
      id: prompt.id, status: 'done', answer: final.text, steps: [expect.objectContaining({ id: progress.id, kind: 'say' })],
    });
  });

  it("scrolls both directions across thousands of items with a bounded contiguous window", async () => {
    const { store, bridge } = setup(); await settle();
    const history = Array.from({ length: 4000 }, (_, i) => item(String(i), i % 2 ? "assistant" : "user", `Message ${i}`));
    bridge.sessionChatRead.mockImplementation(async (_scope, input) => {
      const from = input.following ? Number(input.following) + 1 : Math.max(0, Number(input.before ?? history.length) - 80);
      const end = Math.min(history.length, from + 80);
      return ok(page(2, { items: history.slice(from, end), before: from ? String(from) : null, next: end < history.length ? String(end - 1) : null }));
    });
    await store.refresh();
    for (let i = 0; i < 40; i++) {
      await store.older();
      expect(store.items().length).toBeLessThanOrEqual(320);
      expect(store.items().every((item, i, items) => !i || Number(item.id) === Number(items[i - 1]!.id) + 1)).toBe(true);
    }
    expect(store.historical()).toBe(true);
    const pinned = store.items();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: true, items: history.slice(-80), next: null, state: { ...state, phase: "running" } })));
    await vi.advanceTimersByTimeAsync(80);
    expect(store.items()).toBe(pinned); expect(store.state()?.phase).toBe("running");
    expect(store.exchanges().every(exchange => exchange.status !== 'live')).toBe(true);
    while (store.next()) { await store.newer(); expect(store.items().length).toBeLessThanOrEqual(320); }
    expect(store.items().at(-1)?.id).toBe("3999"); expect(store.historical()).toBe(false);
  });
  it('keeps historical controls and rows available when returning to latest fails', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: 'latest', items:
      Array.from({ length: 320 }, (_, i) => item(String(i), 'user', `Request ${i}`)),
    })));
    await store.refresh();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [item('older', 'user', 'Older')] })));
    await store.older();
    const pinned = store.exchanges();
    const next = store.next();
    expect(next).not.toBeNull();
    bridge.sessionChatRead.mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Try again' } });
    expect(await store.refresh()).toBe(false);
    expect(store.exchanges()).toBe(pinned);
    expect(store.next()).toBe(next);
    expect(store.historical()).toBe(true);
  });
  it('drops compact replies removed from the live tail while reading older history', async () => {
    const { store, bridge } = setup(); await settle();
    const prompt = item('prompt', 'user', 'Request');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: prompt.id, items: [
      prompt, ...Array.from({ length: 318 }, (_, i) => item(`activity-${i}`, 'system', 'Work')),
      item('old-answer', 'assistant', 'Answer before rewind'),
    ] })));
    await store.refresh();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [item('older', 'user', 'Older')] })));
    await store.older();
    expect(store.exchanges().at(-1)?.answer).toBe('Answer before rewind');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { next: null, items: [
      item('new-answer', 'assistant', 'Answer after rewind'),
    ] })));
    await store.newer();
    expect(store.exchanges().at(-1)?.answer).toBe('Answer after rewind');
  });
  it('does not flash a paged historical window before loading the latest session', async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: 'latest', next: null,
      items: Array.from({ length: 320 }, (_, index) => item(String(index), 'user', `Message ${index}`)) })));
    await store.refresh();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { next: 'earlier', items: [item('earlier', 'user', 'Earlier')] })));
    await store.older();
    expect(store.historical()).toBe(true);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 3 }, false); await settle();
    bridge.sessionChatRead.mockReturnValueOnce(deferred<BackendResult<SessionChatPage>>().promise);
    store.open({ scopeId: 'scope', taskId: 1, sessionId: 2 }, false);
    expect(store.loading()).toBe(true);
    expect(store.state()).toBeNull();
    expect(store.items()).toEqual([]);
  });
  it("reconciles the live tail before sending from history and never dispatches a duplicate send", async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: "320", next: null, items: Array.from({ length: 320 }, (_, i) => item(String(i + 320), "user", `Message ${i}`)) })));
    await store.refresh();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [item("earlier", "user", "Earlier")], next: "earlier" })));
    await store.older(); expect(store.historical()).toBe(true);
    store.setDraft("Reply from history");
    const read = deferred<BackendResult<SessionChatPage>>(); bridge.sessionChatRead.mockReturnValueOnce(read.promise);
    const sending = store.submit({ text: store.draft(), intent: "send", context: [] });
    await store.submit({ text: store.draft(), intent: "send", context: [] });
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    store.setDraft("Keep typing while history refreshes");
    read.resolve(ok(page(2, { next: null, items: [item("latest", "user", "Current live tail")] })));
    await sending; expect(bridge.sessionChatCommand).toHaveBeenCalledOnce();
    expect(store.draft()).toBe("Keep typing while history refreshes");
  });
  it("keeps a failed history read retryable and rejects a history reply after navigation", async () => {
    const { store, bridge } = setup(); await settle();
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: "latest", next: null, items: [item("latest", "user", "Latest")] })));
    await store.refresh();
    bridge.sessionChatRead.mockResolvedValueOnce({ ok: false, error: { code: "transport", message: "Try again" } });
    await store.older(); expect(store.historyError()).toBe("Try again"); expect(store.items()[0]?.id).toBe("latest");
    const pending = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockReturnValueOnce(pending.promise);
    const read = store.older(); store.open({ scopeId: "scope", taskId: 1, sessionId: 3 }, false);
    pending.resolve(ok(page(2, { items: [item("old", "user", "Old session")] }))); await read; await settle();
    expect(store.items().some(item => item.id === "old")).toBe(false); expect(store.historyLoading()).toBe(false);
  });
  it("changes an unstarted harness without losing the draft or accepting an old provider reply", async () => {
    const { store, bridge } = setup();
    await settle();
    const available = {
      ...state,
      providerLocked: false,
      providers: [
        { id: "codex", label: "Codex" },
        { id: "claude", label: "Claude Code" },
      ],
    };
    bridge.sessionChatRead.mockResolvedValueOnce(
      ok(page(2, { state: available })),
    );
    await store.refresh();
    store.setDraft("Keep this draft");
    const oldRead = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockReturnValueOnce(oldRead.promise);
    await vi.advanceTimersByTimeAsync(80);
    const catalog = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockReturnValueOnce(catalog.promise);
    const changing = store.perform({
      type: "provider",
      provider: "claude",
      expectedProvider: "codex",
    });
    await settle();
    expect(store.state()).toBe(available);
    expect(store.busy()).toBe("provider");
    expect(store.loading()).toBe(true);
    await store.perform({ type: "model", model: "old-model" });
    await store.submit({
      text: "Keep this draft",
      intent: "send",
      context: [],
    });
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
    catalog.resolve(
      ok(
        page(2, {
          state: {
            ...available,
            provider: "claude",
            models: [{ id: "sonnet", label: "Sonnet" }],
          },
        }),
      ),
    );
    await changing;
    expect(store.busy()).toBe("");
    oldRead.resolve(ok(page()));
    await settle();
    expect(store.state()?.provider).toBe("claude");
    expect(store.state()?.models[0]?.id).toBe("sonnet");
    expect(store.draft()).toBe("Keep this draft");
    expect(bridge.sessionChatCancel).toHaveBeenCalled();
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith("scope", {
      taskId: 1,
      sessionId: 2,
      action: {
        type: "provider",
        provider: "claude",
        expectedProvider: "codex",
      },
    });
  });
  for (const navigate of [false, true]) {
    it(`does not restore old harness settings after ${navigate ? "navigation during reconciliation" : "a failed catalog read"}`, async () => {
      const { store, bridge } = setup();
      await settle();
      bridge.sessionChatRead.mockResolvedValueOnce(
        ok(
          page(2, {
            state: {
              ...state,
              providerLocked: false,
              providers: [{ id: "claude", label: "Claude Code" }],
            },
          }),
        ),
      );
      await store.refresh();
      const catalog = deferred<BackendResult<SessionChatPage>>();
      bridge.sessionChatRead.mockReturnValueOnce(catalog.promise);
      const changing = store.perform({
        type: "provider",
        provider: "claude",
        expectedProvider: "codex",
      });
      await settle();
      if (navigate) {
        store.open({ scopeId: "scope", taskId: 1, sessionId: 3 }, false);
        await settle();
      }
      catalog.resolve({
        ok: false,
        error: { code: "http", status: 503, message: "Unavailable" },
      });
      await changing;
      expect(store.busy()).toBe("");
      expect(store.state()).toEqual(navigate ? state : null);
      expect(store.error()).toBe(navigate ? "" : "Unavailable");
    });
  }
  it("does not dispatch a harness change on started sessions or engines without selection support", async () => {
    const { store, bridge } = setup();
    await settle();
    await store.perform({
      type: "provider",
      provider: "claude",
      expectedProvider: "codex",
    });
    bridge.sessionChatRead.mockResolvedValueOnce(
      ok(
        page(2, {
          state: {
            ...state,
            providerLocked: true,
            providers: [{ id: "claude", label: "Claude Code" }],
          },
        }),
      ),
    );
    await store.refresh();
    await store.perform({
      type: "provider",
      provider: "claude",
      expectedProvider: "codex",
    });
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });
  it("keeps early output under the pending prompt and settles previous cursors until its receipt arrives", async () => {
    const { store, bridge } = setup();
    await settle();
    const old = [
      item("u1", "user", "Hi"),
      item("a1", "assistant", "Hello"),
      item("s1", "system", "Turn completed"),
    ];
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: old })));
    await store.refresh();
    const sending = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(sending.promise);
    const operation = store.submit({
      text: "Write a file",
      intent: "send",
      context: [],
    });
    expect(store.empty()).toBe(false);
    expect(
      store.exchanges().filter((exchange) => exchange.status === "live"),
    ).toHaveLength(1);
    expect(store.exchanges().every((exchange) => !exchange.streaming)).toBe(
      true,
    );
    bridge.sessionChatRead.mockResolvedValueOnce(
      ok(
        page(2, {
          reset: false,
          state: { ...state, phase: "running" },
          events: [
            { type: "item", item: item("a2", "assistant", "Writing the file") },
          ],
        }),
      ),
    );
    await store.refresh();
    expect(
      store
        .exchanges()
        .map((exchange) => [
          exchange.prompt,
          exchange.answer,
          exchange.streaming,
        ]),
    ).toEqual([
      ["Hi", "Hello", false],
      ["Write a file", "Writing the file", true],
    ]);
    bridge.sessionChatRead.mockResolvedValueOnce(
      ok(
        page(2, {
          reset: false,
          state: { ...state, phase: "running" },
          events: [{ type: "item", item: item("u2", "user", "Write a file") }],
        }),
      ),
    );
    await store.refresh();
    expect(
      store.exchanges().map((exchange) => [exchange.prompt, exchange.answer]),
    ).toEqual([
      ["Hi", "Hello"],
      ["Write a file", "Writing the file"],
    ]);
    expect(
      store.exchanges().filter((exchange) => exchange.streaming),
    ).toHaveLength(1);
    sending.resolve(ok({ accepted: true }));
    await operation;
  });
  it("keeps older replies in their original turn when paging overlaps a send and its receipt", async () => {
    const { store, bridge } = setup();
    await settle();
    const review = item("review", "user", "Review the branch");
    const outcome = item("outcome", "system", "Review completed");
    const latest = item("latest", "user", "What are these images?");
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      before: outcome.id,
      leadingPrompt: review,
      items: [outcome, latest, item("latest-answer", "assistant", "They are captures.")],
    })));
    await store.refresh();

    const older = deferred<BackendResult<SessionChatPage>>();
    bridge.sessionChatRead.mockReturnValueOnce(older.promise);
    const paging = store.older();
    const command = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(command.promise);
    const sending = store.submit({ text: "Fix image placement", intent: "send", context: [] });
    const localId = store.exchanges().at(-1)?.id;
    older.resolve(ok(page(2, {
      leadingPrompt: review,
      items: [item("review-answer", "assistant", "I reviewed the branch.")],
    })));
    await paging;

    const answers = () => store.exchanges().map(exchange => [exchange.prompt, exchange.answer]);
    const previous = [["Review the branch", "I reviewed the branch."], ["What are these images?", "They are captures."]];
    expect(answers()).toEqual([...previous, ["Fix image placement", ""]]);

    const running = { ...state, phase: "running" as const };
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      reset: false, state: running,
      events: [{ type: "item", item: item("new-answer", "assistant", "I am tracing the images.") }],
    })));
    await vi.advanceTimersByTimeAsync(80);
    const expected = [...previous, ["Fix image placement", "I am tracing the images."]];
    expect(answers()).toEqual(expected);

    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      reset: false, state: running,
      events: [{ type: "item", item: item("new-prompt", "user", "Fix image placement") }],
    })));
    await vi.advanceTimersByTimeAsync(80);
    expect(answers()).toEqual(expected);
    expect(store.exchanges().at(-1)).toMatchObject({ id: "new-prompt", renderId: localId });

    command.resolve(ok({ accepted: true }));
    await sending;
  });

  it("preserves saved turn order and ignores an older matching prompt on a live reset", async () => {
    const { store, bridge } = setup();
    await settle();
    const latest = item("latest", "user", "Latest saved request");
    const latestReply = item("latest-reply", "assistant", "Latest saved reply");
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [latest, latestReply] })));
    await store.refresh();

    const command = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(command.promise);
    const sending = store.submit({ text: "Run the check", intent: "send", context: [] });
    const localId = store.exchanges().at(-1)?.id;
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [
      item("old-match", "user", "Run the check"),
      item("old-reply", "assistant", "Old check result"),
      latest, latestReply,
      item("another-prompt", "user", "An intervening request"),
      item("another-reply", "assistant", "Its reply"),
      item("saved-prompt", "user", "Run the check"),
      item("saved-reply", "assistant", "Current check result"),
    ] })));
    await store.refresh();

    expect(store.exchanges().map(exchange => [exchange.id, exchange.answer])).toEqual([
      ["old-match", "Old check result"],
      ["latest", "Latest saved reply"],
      ["another-prompt", "Its reply"],
      ["saved-prompt", "Current check result"],
    ]);
    expect(store.exchanges().at(-1)?.renderId).toBe(localId);
    command.resolve(ok({ accepted: true }));
    await sending;
  });

  it("retains the current optimistic turn when a follow-up is queued before its user receipt", async () => {
    const { store, bridge } = setup();
    await settle();
    const old = [item("u1", "user", "Hi"), item("a1", "assistant", "Hello")];
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: old })));
    await store.refresh();
    bridge.sessionChatRead.mockResolvedValueOnce(
      ok(
        page(2, {
          items: [...old, item("a2", "assistant", "Working on it")],
          state: { ...state, phase: "running" },
        }),
      ),
    );
    await store.submit({ text: "Write a file", intent: "send", context: [] });
    await settle();
    const queued = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(queued.promise);
    const operation = store.submit({
      text: "Also add a test",
      intent: "queue",
      context: [],
    });
    expect(store.queue().at(-1)?.text).toBe("Also add a test");
    expect(
      store.exchanges().map((exchange) => [exchange.prompt, exchange.answer]),
    ).toEqual([
      ["Hi", "Hello"],
      ["Write a file", "Working on it"],
    ]);
    expect(
      store.exchanges().filter((exchange) => exchange.streaming),
    ).toHaveLength(1);
    queued.resolve({
      ok: false,
      error: { code: "http", status: 400, message: "Queue rejected" },
    });
    await operation;
    expect(store.draft()).toBe("Also add a test");
    expect(store.exchanges().at(-1)?.prompt).toBe("Write a file");
  });
  it("keeps archived conversations read only and does not poll their runtime", async () => {
    const { store, bridge } = setup();
    await settle();
    store.open({ scopeId: "scope", taskId: 1, sessionId: 3 }, true);
    await settle();
    const calls = bridge.sessionChatRead.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    await store.perform({ type: "stop" });
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    expect(bridge.sessionChatRead).toHaveBeenCalledTimes(calls);
  });
  it.each(['automatic', 'steer'] as const)('shows a queued prompt before the agent responds on %s dispatch', async dispatch => {
    const { store, bridge } = setup();
    await settle();
    const initial = [item('u1', 'user', 'Initial prompt'), item('a1', 'assistant', 'Initial answer')];
    const first = { id: 'q1', text: 'Same follow-up' };
    const second = { id: 'q2', text: first.text };
    const running: SessionChatState = { ...state, phase: 'running', activePromptId: 'u1' };
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: initial,
      state: { ...running, queue: [first, second] },
    })));
    await store.refresh();
    expect(store.exchanges()).toHaveLength(1);
    const command = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(command.promise);
    const steering = dispatch === 'steer' ? store.perform({ type: 'steer-queued', id: first.id }) : undefined;
    if (steering) {
      expect(store.exchanges().at(-1)).toMatchObject({ prompt: first.text, isNew: true });
      expect(store.queue()).toEqual([second]);
    }
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      reset: false,
      state: {
        ...running, queue: [second],
        dispatchingPrompts: [{ ...first, timestamp: initial[1]!.timestamp }],
      },
    })));
    await vi.advanceTimersByTimeAsync(80);
    await settle();
    const renderId = store.exchanges().at(-1)?.id;
    expect(store.exchanges().at(-1)).toMatchObject({ prompt: first.text, isNew: true, status: 'live' });
    expect(store.exchanges()).toHaveLength(2);
    const receipt = item('native-user', 'user', 'Same follow-up');
    const answer = item('a2', 'assistant', 'New answer');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      reset: false,
      events: [{ type: 'item', item: receipt }, { type: 'item', item: answer }],
      state: { ...running, activePromptId: receipt.id, queue: [second] },
    })));
    if (steering) {
      command.resolve(ok({ accepted: true }));
      await steering;
    } else {
      await vi.advanceTimersByTimeAsync(80);
    }
    await settle();
    expect(store.exchanges().map(exchange => [exchange.id, exchange.prompt, exchange.answer])).toEqual([
      ['u1', 'Initial prompt', 'Initial answer'], ['native-user', 'Same follow-up', 'New answer'],
    ]);
    expect(store.exchanges().at(-1)).toMatchObject({ id: receipt.id, renderId, isNew: true });
    expect(store.queue().map(item => item.id)).toEqual(['q2']);
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [...initial, receipt, answer] })));
    await store.refresh();
    expect(store.exchanges().filter(exchange => exchange.prompt === 'Same follow-up')).toHaveLength(1);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(dispatch === 'steer' ? 1 : 0);
  });

  it("restores a rejected steer and leaves cancelled queued messages out of the transcript", async () => {
    const { store, bridge } = setup();
    await settle();
    const first = { id: 'q1', text: 'Keep this follow-up' };
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, {
      items: [item('u1', 'user', 'Initial prompt')],
      state: { ...state, phase: 'running', queue: [first] },
    })));
    await store.refresh();
    const command = deferred<BackendResult<{ readonly accepted: true }>>();
    bridge.sessionChatCommand.mockReturnValueOnce(command.promise);
    const steering = store.perform({ type: 'steer-queued', id: first.id });
    expect(store.exchanges().at(-1)?.prompt).toBe(first.text);
    command.resolve({ ok: false, error: { code: 'http', status: 409, message: 'Steer failed.' } });
    await steering;
    expect(store.exchanges().map(exchange => exchange.prompt)).toEqual(['Initial prompt']);
    expect(store.queue()).toEqual([first]);
    expect(store.error()).toBe('Steer failed.');
    bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: false, state: { ...state, phase: 'running' } })));
    await vi.advanceTimersByTimeAsync(80);
    await settle();
    expect(store.queue()).toEqual([]);
    expect(store.exchanges().map(exchange => exchange.prompt)).toEqual(['Initial prompt']);
  });
});
describe("provider-neutral transcript presentation", () => {
  it('keeps distinct Claude blocks and repeated replies while pairing streamed and saved copies', () => {
    const previous = item('msg_progress:0', 'assistant', 'Ready.');
    const thought = item('msg_final:0', 'thinking', 'Check both results.');
    const first = item('msg_final:1', 'assistant', 'Ready.');
    const second = item('msg_final:2', 'assistant', 'Both results match.');
    const [exchange, later] = chatExchanges([
      item('u1', 'user', 'Check both results'), previous, thought, first, second,
      item('u2', 'user', 'Check again'), item('msg_next:0', 'assistant', 'Ready.'),
      { ...previous, id: 'msg_progress:assistant:0' },
      { ...thought, id: 'msg_final:thinking:0' },
      { ...first, id: 'msg_final:assistant:0' },
      { ...second, id: 'msg_final:assistant:1' },
    ], state, new Set());
    expect(exchange?.steps.map(step => [step.id, step.text])).toEqual([
      [previous.id, 'Ready.'], [thought.id, thought.text],
    ]);
    expect(exchange?.answerId).toBe(first.id);
    expect(exchange?.answer).toBe('Ready.\n\nBoth results match.');
    expect(later?.answer).toBe('Ready.');
  });

  it('keeps tool previews at the result even when the call and result straddle commentary', () => {
    const media = [{ id: 'image', path: '/generated.png', caption: 'Result', inline: true }];
    const output = item('image-output', 'tool_result', 'Image attachment', { toolId: 'draw', media });
    const input = item('draw', 'tool_use', '', { toolId: 'draw', toolName: 'imagegen' });
    const prompt = item('prompt', 'user', 'Draw it');
    const commentary = item('commentary', 'assistant', 'Rendering now');
    const reply = 'Done\n\n![Preview](</generated.png>)\n\nCaption below.';
    const [exchange] = chatExchanges([prompt, input, commentary, output, item('final', 'assistant', reply)], state, new Set());
    expect(exchange?.answer).toBe(reply);
    expect(exchange?.steps.map(step => step.id)).toEqual(['draw', 'commentary', 'image-output']);
    expect(exchange?.steps.at(-1)).toMatchObject({
      kind: 'media', media: [{ path: '/generated.png', caption: 'Result' }],
    });
    const [late] = chatExchanges([prompt, input, commentary, output], state, new Set());
    expect(late?.answer).toBe(commentary.text);
    expect(late?.answerBeforeStepId).toBe(output.id);
    const [failed] = chatExchanges([prompt, input, { ...output, error: true }, item('final', 'assistant', 'Could not draw it')], state, new Set());
    expect(failed?.steps.map(step => step.id)).toEqual(['draw']);
  });

  it("keeps inline images with their source commentary instead of appending them to the answer", () => {
    const [exchange] = chatExchanges([
      item("u", "user", "Check it"),
      item("image", "assistant", "First capture", { media: [
        { id: "image-1", path: "/tmp/capture.png", caption: "Capture", inline: true },
      ] }),
      item("tool", "tool_use", "", { toolId: "check", toolName: "bash" }),
      item("final", "assistant", "Done"),
    ], null, new Set());
    expect(exchange?.answer).toBe("Done");
    expect(exchange?.steps.find(step => step.id === "image")?.text)
      .toBe("First capture\n\n![Capture](/tmp/capture.png)");
  });

  it("measures settled turns from the prompt to their last activity and lets live turns count", () => {
    const at = (time: string) => ({ timestamp: `2026-10-28T12:${time}Z` });
    const items = [
      item("u1", "user", "Fix it", at("00:00")),
      item("a1", "assistant", "Done", at("02:14")),
      item("u2", "user", "Again", at("03:00")),
      item("t2", "tool_use", "", { ...at("03:05"), toolKind: "bash" }),
    ];
    const [settled, live] = chatExchanges(items, { ...state, phase: "running" }, new Set());
    expect(settled).toMatchObject({ status: "done", duration: 134 });
    expect(live).toMatchObject({ status: "live", duration: undefined, startedAt: Date.parse("2026-10-28T12:03:00Z") });
    const [partial] = chatExchanges([item("a0", "assistant", "Earlier", at("01:00"))], state, new Set());
    expect(partial?.duration).toBeUndefined();
  });
  it('pairs a result with the call identity when a provider omits its separate tool ID', () => {
    const [exchange] = chatExchanges([
      item('user', 'user', 'Check it'),
      item('call', 'tool_use', '', { toolKind: 'bash', input: '{"command":"pnpm test"}' }),
      item('result', 'tool_result', 'Tests passed', { toolId: 'call', truncated: true }),
    ], state, new Set());
    expect(exchange?.steps).toHaveLength(1);
    expect(exchange?.steps[0]).toMatchObject({ id: 'call', status: 'done', presentation: { shell: { output: 'Tests passed' } }, fullContent: { outputId: 'result' } });
  });
  it("preserves commentary order, tool input/output, explicit failures and final Markdown", () => {
    const exchanges = chatExchanges(
      [
        item("u", "user", "Fix it"),
        item("a", "assistant", "Checking"),
        item("t", "tool_use", "", {
          toolId: "call",
          toolKind: "mcp",
          toolName: "External tool",
          input: '{"query":"test"}',
        }),
        item("r", "tool_result", "Failed to connect", {
          toolId: "call",
          error: true,
        }),
        item("done", "assistant", "Here is the result."),
      ],
      state,
      new Set(),
    );
    expect(exchanges[0]?.steps.map((step) => step.id)).toEqual(["a", "t"]);
    expect(exchanges[0]?.steps[1]).toMatchObject({
      status: "failed",
      verb: "External tool",
      presentation: { blocks: expect.arrayContaining([expect.objectContaining({ text: "Failed to connect" })]) },
    });
    expect(exchanges[0]?.answer).toBe("Here is the result.");
    expect(exchanges[0]?.answerBeforeStepId).toBeUndefined();
  });
  it("projects the same connected operation from live evidence and compact saved history", () => {
    const prompt = item("u", "user", "Find the tracking issue");
    const call = item("lookup", "tool_use", "", {
      toolKind: "mcp", toolName: "MCP",
      input: '{"tool":"get_issue","server":"issue_tracker","issue_id":"PAY-218"}',
    });
    const live = chatExchanges([prompt, call], { ...state, phase: "running" }, new Set())[0]?.steps[0];
    const saved = chatExchanges([prompt, {
      ...call, input: "",
      toolDetails: { revision: "a".repeat(64), summary: "Get issue", meta: "issue_tracker" },
      receipt: { id: "receipt", error: false },
    }], state, new Set())[0]?.steps[0];
    const heading = { id: "lookup", verb: "Get issue", detail: "", meta: "issue_tracker" };
    expect(live).toMatchObject({ ...heading, status: "running" });
    expect(saved).toMatchObject({ ...heading, status: "done", deferredTool: { item: { id: "lookup" } } });
  });
  it("labels a standalone receipt as a result with or without its invocation", () => {
    const receipt = item("receipt", "tool_result", "Tests unavailable", {
      toolId: "outside-window", toolKind: "bash", toolName: "Bash", error: true,
      execution: { exitCode: 2 },
    });
    const legacy = chatExchanges([receipt], state, new Set())[0]?.steps[0];
    const saved = chatExchanges([{
      ...receipt, text: "", toolDetails: { revision: "a".repeat(64) },
      invocation: { id: "call", toolKind: "bash", toolDetails: { revision: "b".repeat(64), summary: "pnpm test" } },
    }], state, new Set())[0]?.steps[0];
    expect(legacy).toMatchObject({
      id: "receipt", verb: "Result", detail: "Run command", meta: "Exit 2", presentation: { shell: { output: "Tests unavailable" } },
    });
    expect(saved).toMatchObject({
      id: "receipt", verb: "Result", detail: "pnpm test",
      deferredTool: { item: { id: "call" }, result: { id: "receipt" } },
    });
  });
  it("keeps work on both sides of the latest message, including late paired results", () => {
    const items = [
      item("u", "user", "Check it"),
      item("before", "tool_use", "", { toolId: "first", toolKind: "read" }),
      item("a", "assistant", "Now checking tests"),
      item("late", "tool_result", "Read output", { toolId: "first" }),
      item("after", "tool_use", "", { toolId: "second", toolKind: "bash" }),
    ];
    const exchange = chatExchanges(items, { ...state, phase: "running" }, new Set())[0]!;
    expect(exchange.steps.map(step => step.id)).toEqual(["before", "after"]);
    expect(exchange.answerBeforeStepId).toBe("after");
    expect(JSON.stringify(exchange.steps[0]?.presentation?.blocks)).toContain("Read output");
    const completed = chatExchanges([...items, item("final", "assistant", "Done")], state, new Set())[0]!;
    expect(completed.steps.map(step => step.id)).toEqual(["before", "a", "after"]);
    expect(completed.answerBeforeStepId).toBeUndefined();
    expect(completed.answer).toBe("Done");
  });
  it("renders partial history and orphan results instead of silently discarding them", () => {
    const exchanges = chatExchanges(
      [item("orphan", "tool_result", "Tool output", { toolId: "missing" })],
      state,
      new Set(),
    );
    expect(exchanges[0]?.prompt).toBe("");
    expect(JSON.stringify(exchanges[0]?.steps[0]?.presentation?.blocks)).toContain("Tool output");
  });
  it("keeps the last reply visible when system records or tool receipts follow it", () => {
    for (const kind of [
      "system",
      "tool_result",
      "thinking",
      "error",
    ] as const) {
      const exchanges = chatExchanges(
        [
          item("u", "user", "Hi"),
          item("a", "assistant", "The final reply"),
          item("tail", kind, "Trailing record"),
        ],
        state,
        new Set(),
      );
      expect(exchanges[0]?.answer).toBe("The final reply");
      expect(exchanges[0]?.steps.some((step) => step.id === "a")).toBe(false);
      expect(exchanges[0]?.steps.some((step) => step.id === "tail")).toBe(true);
      expect(exchanges[0]?.streaming).toBe(false);
    }
  });
  it("does not put a reply cursor on completed commentary while a tool or question is active", () => {
    const items = [
      item("u", "user", "Work"),
      item("a", "assistant", "Checking"),
      item("t", "tool_use", "", { toolId: "call" }),
    ];
    expect(
      chatExchanges(items, { ...state, phase: "running" }, new Set())[0]
        ?.streaming,
    ).toBe(false);
    expect(
      chatExchanges(
        items.slice(0, 2),
        { ...state, phase: "waiting" },
        new Set(),
      )[0]?.streaming,
    ).toBe(false);
  });
});


it('keeps the visible chat lifetime and incremental cursor across same-machine recovery', async () => {
  const { store, bridge, scope } = setup(); await settle();
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [item('kept', 'user', 'Keep my reading position')] })));
  await store.refresh(); const view = store.viewRevision();
  TestBed.inject(SessionChatDrafts).rebind('scope', 'recovered');
  scope.set({ revision: 2, scope: { id: 'recovered', environment: { kind: 'local' } } });
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { reset: false, items: [], events: [] })));
  store.open({ scopeId: 'recovered', taskId: 1, sessionId: 2 }, false); await settle();
  expect(store.viewRevision()).toBe(view); expect(store.items()[0]?.id).toBe('kept');
  expect(bridge.sessionChatRead).toHaveBeenLastCalledWith('recovered', expect.objectContaining({ after: 'cursor' }));
});

it('warms a hovered saved turn on the recovered scope while history is still pending', async () => {
  const activityRevision = 'a'.repeat(64);
  const prompt = item('saved', 'user', 'Saved question', { completedTurn: {
    revision: activityRevision, endId: 'reply', reply: [item('reply', 'assistant', 'Saved answer')],
    beforeReply: 1, total: 1, counts: {}, failures: 0,
  } });
  const { store, bridge, scope } = setup({ initial: Promise.resolve(ok(page(2, { items: [prompt] }))) });
  await settle();
  TestBed.tick();
  const activity = item('activity', 'assistant', 'Previous work');
  bridge.sessionChatTurnWork.mockImplementation(async (_scope, { taskId, sessionId, turnId, revision, offset }) =>
    ok({ taskId, sessionId, turnId, revision, offset, total: 1, nextOffset: null, timeline: [activity] }));
  store.work.hint(prompt.id);
  await settle();
  expect(bridge.sessionChatTurnWork.mock.calls.map(([scope]) => scope)).toEqual(['scope']);

  const history = deferred<BackendResult<SessionChatPage>>();
  bridge.sessionChatRead.mockReturnValueOnce(history.promise);
  TestBed.inject(SessionChatDrafts).rebind('scope', 'recovered');
  scope.set({ revision: 2, scope: { id: 'recovered', environment: { kind: 'local' } } });
  store.open({ scopeId: 'recovered', taskId: 1, sessionId: 2 }, false);
  TestBed.tick();
  await settle();
  expect(bridge.sessionChatTurnWork.mock.calls.map(([scope]) => scope)).toEqual(['scope', 'recovered']);
  store.work.toggle(prompt.id, true);
  expect(store.work.open().get(prompt.id)?.items).toEqual([activity]);
  expect(bridge.sessionChatTurnWork).toHaveBeenCalledTimes(2);
  history.resolve(ok(page(2, { reset: false })));
  await settle();
});

it('keeps an earlier-history window on screen instead of jumping to latest after recovery', async () => {
  const { store, bridge, scope } = setup(); await settle();
  const items = Array.from({ length: 320 }, (_, index) => item(String(index), 'user', `Request ${index}`));
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { before: items[0]!.id, items }))); await store.refresh();
  bridge.sessionChatRead.mockResolvedValueOnce(ok(page(2, { items: [item('older', 'user', 'Reading history')] }))); await store.older();
  expect(store.historical()).toBe(true);
  const calls = bridge.sessionChatRead.mock.calls.length, view = store.viewRevision();
  TestBed.inject(SessionChatDrafts).rebind('scope', 'recovered'); scope.set({ revision: 2, scope: { id: 'recovered', environment: { kind: 'local' } } });
  store.open({ scopeId: 'recovered', taskId: 1, sessionId: 2 }, false); await settle();
  expect(store.items()[0]?.id).toBe('older'); expect(store.viewRevision()).toBe(view); expect(bridge.sessionChatRead.mock.calls.length).toBeGreaterThan(calls);
});
