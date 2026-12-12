import { TestBed } from '@angular/core/testing';
import type { BackendResult, TaskReviewPage, TaskReviewRead } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { LeadToolReader, type LeadToolWindow } from './lead-tool-reader';

const windowFor = (scopeId: string, taskIds: number[], tool: LeadToolWindow['tool'] = 'changes'): LeadToolWindow =>
  ({ scopeId, leadId: 7, tool, taskIds, appsAvailable: false });
const emptyPage = (taskId: number): BackendResult<TaskReviewPage> => ({ ok: true, value: {
  taskId, comparison: 'branch', offset: 0, nextOffset: null, total: 0, branch: 'feat/checkout', base: 'origin/main',
  revision: 'd'.repeat(64), head: null, files: [], lineTotals: { add: 0, del: 0 },
} });
afterEach(() => TestBed.resetTestingModule());

describe('whole-lead tool metadata', () => {
  it('limits concurrent Git reads, cancels departed tasks and ignores replies from the previous scope', async () => {
    const calls: { scope: string; input: TaskReviewRead; finish: (reply: BackendResult<TaskReviewPage>) => void }[] = [];
    const bridge = {
      taskReviewList: (scope: string, input: TaskReviewRead) => new Promise<BackendResult<TaskReviewPage>>(finish => calls.push({ scope, input, finish })),
      taskReviewCancel: vi.fn(async () => undefined),
    };
    TestBed.configureTestingModule({ providers: [LeadToolReader, { provide: ELEVENEX_BRIDGE, useValue: bridge }] });
    const reader = TestBed.inject(LeadToolReader);
    reader.show(windowFor('local', [1, 2, 3, 4, 5, 6, 7]));
    expect(calls.map(call => call.input.taskId)).toEqual([1, 2]);
    reader.refresh();
    expect(calls).toHaveLength(2);
    calls[0]!.finish(emptyPage(1));
    await vi.waitFor(() => expect(calls.map(call => call.input.taskId)).toEqual([1, 2, 3]));
    reader.show(windowFor('remote', [1]));
    expect(bridge.taskReviewCancel.mock.calls).toEqual([['local', calls[1]!.input.requestId], ['local', calls[2]!.input.requestId]]);
    calls[1]!.finish(emptyPage(2)); calls[2]!.finish(emptyPage(3));
    await vi.waitFor(() => expect(calls.at(-1)?.scope).toBe('remote'));
    expect([...reader.groups().keys()]).toEqual([1]);
    expect(reader.groups().get(1)).toEqual({ loading: true });
    TestBed.resetTestingModule();
    expect(bridge.taskReviewCancel).toHaveBeenLastCalledWith('remote', calls.at(-1)!.input.requestId);
  });

  it('opens exact resources and keeps a working browser tab available when the port listing fails', async () => {
    const bridge = {
      taskBrowserPreview: vi.fn(async (scopeId: string, taskId: number) => ({ ok: true, value: {
        scopeId, taskId, active: 'tab', tabs: [{ id: 'tab', title: 'Checkout', url: 'http://localhost:3000/' }],
      } })),
      taskBrowserRead: vi.fn(),
      taskTerminalList: vi.fn(async () => ({ ok: false, error: { code: 'unavailable', message: 'Port listing unavailable' } })),
    };
    TestBed.configureTestingModule({ providers: [LeadToolReader, { provide: ELEVENEX_BRIDGE, useValue: bridge }] });
    const reader = TestBed.inject(LeadToolReader);
    reader.show(windowFor('test', [3], 'browser'));
    await vi.waitFor(() => expect(reader.loading()).toBe(false));
    expect(bridge.taskBrowserRead).not.toHaveBeenCalled();
    const group = reader.groups().get(3)?.data;
    expect(group?.rows[0]?.resource).toEqual({ tool: 'browser', tabId: 'tab' });
    expect(group?.warning).toContain('dev servers');
    reader.show(windowFor('test', [3], 'browser'));
    expect(bridge.taskBrowserPreview).toHaveBeenCalledTimes(1);
    reader.refresh(3);
    await vi.waitFor(() => expect(bridge.taskBrowserPreview).toHaveBeenCalledTimes(2));
  });
});
