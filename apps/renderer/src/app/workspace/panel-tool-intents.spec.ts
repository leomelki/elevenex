import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ElevenexBridge } from '@elevenex/shared';
import { describe, expect, it, vi } from 'vitest';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import type { Decision } from '../leads/decisions/decision.models';
import { PanelToolIntents } from './panel-tool-intents';
import { WorkspaceStore } from './workspace.store';

const decision: Decision = {
  id: '18', kind: 'approval', lead: { id: '4', title: 'Checkout' }, reviewTaskId: '23', question: 'Merge the reviewed branch?',
  state: 'open', version: 3, since: 0, brief: null, options: [], blocks: 1,
};

function setup() {
  const workspace = { scopeId: signal<string | null>('scope-a'), activeProject: signal('all'), offline: signal(false), taskReviewAvailable: signal(true) };
  const bridge = {
    taskBrowserPreview: vi.fn<NonNullable<ElevenexBridge['taskBrowserPreview']>>(),
    taskReviewList: vi.fn<NonNullable<ElevenexBridge['taskReviewList']>>(),
    taskReviewCancel: vi.fn<NonNullable<ElevenexBridge['taskReviewCancel']>>().mockResolvedValue(),
  };
  TestBed.configureTestingModule({ providers: [PanelToolIntents, { provide: WorkspaceStore, useValue: workspace }, { provide: ELEVENEX_BRIDGE, useValue: bridge }] });
  return { tools: TestBed.inject(PanelToolIntents), workspace, bridge };
}

describe('workspace panel intents', () => {
  it('sends an inspection with the exact approval and keeps notes and progress local to its version and workspace', () => {
    const { workspace, tools } = setup(), open = vi.fn();
    tools.requests.subscribe(open);
    tools.editNote(decision, 'Ready to merge.');
    tools.reviewDecision(decision);
    expect(open).toHaveBeenCalledWith({ scopeId: 'scope-a', projectId: 'all', tool: 'changes', taskId: 23, decisionId: 18, decisionVersion: 3, leadId: 4 });
    expect(tools.approvalNote(18, 3)).toBe('Ready to merge.');
    expect(tools.approvalNote(18, 4)).toBe('');
    tools.saveReview({ decisionId: 18, version: 3, viewed: 1, total: 3 });
    workspace.activeProject.set('2');
    expect(tools.progressFor(18, 3)).toBeNull();
    expect(tools.approvalNote(18, 3)).toBe('');
    workspace.offline.set(true);
    tools.reviewDecision(decision);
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
    expect(peek.browser).toEqual({ address: 'http://localhost:3000/cart', title: 'Checkout demo', thumbnail: undefined });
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
