import type { BackendApi } from '@elevenex/shared';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ElevenexBridge } from '@elevenex/shared';
import { describe, expect, it, vi } from 'vitest';
import { BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { PanelToolIntents } from './panel-tool-intents';
import { WorkspaceStore } from './workspace.store';

function setup() {
  const workspace = { scopeId: signal<string | null>('scope-a'), activeProject: signal('all'), offline: signal(false), taskReviewAvailable: signal(true) };
  const bridge = {
    taskBrowserPreview: vi.fn<NonNullable<ElevenexBridge['taskBrowserPreview']>>(),
    taskReviewList: vi.fn<NonNullable<BackendApi['taskReviewList']>>(),
    taskReviewCancel: vi.fn<NonNullable<BackendApi['taskReviewCancel']>>().mockResolvedValue(),
  };
  TestBed.configureTestingModule({ providers: [PanelToolIntents, { provide: WorkspaceStore, useValue: workspace }, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useValue: bridge }] });
  return { tools: TestBed.inject(PanelToolIntents), workspace, bridge };
}

describe('workspace panel intents', () => {
  it('scopes task tools to the current project and ignores offline requests', () => {
    const { workspace, tools } = setup(), open = vi.fn();
    tools.requests.subscribe(open);
    tools.openTask({ tool: 'changes', taskId: '23' });
    expect(open).toHaveBeenCalledWith({ scopeId: 'scope-a', projectId: 'all', tool: 'changes', taskId: 23 });
    workspace.offline.set(true);
    tools.openTask({ tool: 'code', taskId: '23' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(tools.peek()).toBeNull();
  });

  it('shares the visible page thumbnail with the task peek and reads one bounded branch page', async () => {
    const { tools, bridge } = setup();
    bridge.taskBrowserPreview.mockResolvedValue({ ok: true, value: { scopeId: 'scope-a', taskId: 23, active: 'live', tabs: [{ id: 'live', title: 'Checkout demo', url: 'http://localhost:3000/cart' }] } });
    bridge.taskReviewList.mockResolvedValue({ ok: true, value: {
      taskId: 23, comparison: 'branch', branch: 'feat/cart', base: null, head: null, revision: 'r', offset: 0, nextOffset: null,
      files: ['one', 'two', 'three', 'four'].map(path => ({ path, status: 'M', del: 1, add: 2 })), total: 4, lineTotals: { del: 4, add: 8 },
    } });
    const { signal: active } = new AbortController();
    const [card, peek] = await Promise.all([tools.peek()!('23', active), tools.peek()!('23', active)]);
    expect(card).toBe(peek);
    const visit = vi.fn();
    tools.requests.subscribe(visit);
    tools.openTask({ taskId: '23', tool: 'browser', tabId: peek.browser?.tabId });
    expect(visit).toHaveBeenCalledExactlyOnceWith({
      scopeId: 'scope-a', projectId: 'all', taskId: 23, tool: 'browser', tabId: 'live',
    });
    expect(peek.browser).toEqual({ tabId: 'live', address: 'http://localhost:3000/cart', title: 'Checkout demo', thumbnail: undefined });
    expect(peek.changes).toMatchObject({ add: 8, del: 4, paths: ['one', 'two', 'three'], total: 4 });
    await tools.peek()!('23', active);
    expect(bridge.taskBrowserPreview).toHaveBeenCalledTimes(1);
    expect(bridge.taskReviewList).toHaveBeenCalledTimes(1);
  });

  it('cancels a dismissed peek and discards a late reply after a scope switch', async () => {
    const { tools, bridge, workspace } = setup();
    bridge.taskBrowserPreview.mockResolvedValue({ ok: true, value: { scopeId: 'scope-a', taskId: 23, active: null, tabs: [] } });
    let finish!: () => void;
    bridge.taskReviewList.mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ ok: false, error: { code: 'unavailable', message: 'Task closed' } });
    }));
    const read = new AbortController();
    const result = tools.peek()!('23', read.signal);
    await Promise.resolve();
    read.abort();
    workspace.scopeId.set('scope-b');
    finish();
    expect(await result).toEqual({});
    expect(bridge.taskReviewCancel).toHaveBeenCalledWith('scope-a', bridge.taskReviewList.mock.calls[0]![1].requestId);
  });

  it('limits visible cards to two concurrent reads and skips queued work after a scroll', async () => {
    const { tools, bridge } = setup();
    const complete = new Map<number, () => void>();
    bridge.taskBrowserPreview.mockImplementation(async (scopeId, taskId) => ({ ok: true, value: { scopeId, taskId, active: null, tabs: [] } }));
    bridge.taskReviewList.mockImplementation((_scope, input) => new Promise(resolve => {
      complete.set(input.taskId, () => resolve({ ok: false, error: { code: 'unavailable', message: 'Closed' } }));
    }));
    const request = tools.peek()!;
    const visible = new AbortController(), secondConsumer = new AbortController(), scrolledAway = new AbortController();
    const reads = [request('21', visible.signal), request('21', secondConsumer.signal), request('22', visible.signal), request('23', scrolledAway.signal)];
    await Promise.resolve();
    expect([...complete.keys()]).toEqual([21, 22]);
    visible.abort();
    expect(bridge.taskReviewCancel).toHaveBeenCalledTimes(1); // The open peek still needs task 21.
    scrolledAway.abort();
    secondConsumer.abort();
    expect(bridge.taskReviewCancel).toHaveBeenCalledTimes(2);
    for (const resolve of complete.values()) resolve();
    await Promise.all(reads);
    expect(bridge.taskReviewList).toHaveBeenCalledTimes(2);
    expect(bridge.taskBrowserPreview).toHaveBeenCalledTimes(2);
  });
});
