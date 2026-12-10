import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { BackendResult, LeadPlanEntry, TaskReviewPage, TaskReviewRead } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { SessionChatClient } from '../../backend/session-chat-client.service';
import { WindowVisibilityService } from '../../shell/window-visibility.service';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadsWorkspace } from '../application/leads-workspace';
import { LeadToolsComponent } from './lead-tools.component';

function entry(id: number, title: string, stage: LeadPlanEntry['stage']): LeadPlanEntry {
  return { id, entryKey: String(id), taskId: id, title, stage, position: id, origin: 'planned', agentSessionId: id, ownershipVersion: 1,
    branch: 'changes/' + id, brief: '', doneWhen: '', reportSpec: '', scope: [], after: [], base: 'default', queueReason: null, lastReport: null, baseCommit: null };
}
function setup() {
  const entries = [entry(11, 'Checkout form', 'ready'), entry(12, 'Coupon validation', 'working'), entry(13, 'Retry handling', 'ready')];
  const details = signal(new Map([[7, { id: 7, projectId: 1, state: 'active', entries }]]));
  const leads = {
    details, scopeId: signal('scope'), detailErrors: signal(new Map()), owners: signal(new Map()),
    watchDetail: vi.fn(() => vi.fn()), ownershipVersion: () => 0,
    messageStates: signal(new Map()), messageAgent: vi.fn(async () => true),
  };
  const bridge = {
    taskReviewList: vi.fn(async (_scope: string, input: TaskReviewRead): Promise<BackendResult<TaskReviewPage>> => ({ ok: true, value: {
      ...input, branch: 'changes/' + input.taskId, base: 'main', head: 'a', revision: 'b'.repeat(64), offset: 0, total: 1,
      files: [{ path: input.taskId + '.ts', status: 'A', add: 1, del: 0 }], lineTotals: { add: 1, del: 0 }, nextOffset: null,
    } })),
    taskReviewFile: vi.fn(async () => ({ ok: false, error: { code: 'unavailable', message: 'No detail' } })),
  };
  TestBed.configureTestingModule({ providers: [
    { provide: LeadsWorkspace, useValue: { leads, decisions: { open: signal([]) } } },
    { provide: WorkspaceStore, useValue: { activeProject: signal('1'), offline: signal(false), taskRecord: () => null, taskAppsAvailable: signal(false), taskReviewAvailable: signal(true) } },
    { provide: ELEVENEX_BRIDGE, useValue: bridge }, { provide: SessionChatClient, useValue: {} },
    { provide: WindowVisibilityService, useValue: { hidden: signal(false) } },
  ] });
  const fixture = TestBed.createComponent(LeadToolsComponent);
  fixture.componentRef.setInput('leadId', 7); fixture.componentRef.setInput('tool', 'changes');
  const root = fixture.nativeElement as HTMLElement;
  const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === text);
  const rendered = async () => { fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges(); };
  return { fixture, root, rendered, leads, button, entries };
}
afterEach(() => TestBed.resetTestingModule());

describe('whole-lead tool navigation', () => {
  it('groups files by checkout, opens the exact file and preserves plan order in the stage filter', async () => {
    const { fixture, root, rendered, button } = setup(), opened = vi.fn();
    fixture.componentInstance.toolRequested.subscribe(opened);
    await rendered();
    const file = () => root.querySelector<HTMLButtonElement>('section[aria-label="Coupon validation"] .resource');
    await vi.waitFor(() => { fixture.detectChanges(); expect(file(), root.textContent ?? '').not.toBeNull(); });
    file()!.click();
    expect(opened).toHaveBeenCalledWith({ scopeId: 'scope', leadId: 7, taskId: 12, tool: 'changes', path: '12.ts' });
    button('Ready')!.click(); await rendered();
    expect([...root.querySelectorAll('.group')].map(item => item.getAttribute('aria-label'))).toEqual(['Checkout form', 'Retry handling']);
  });

  it('walks only ready tasks, keeps text entry independent of J/K, and restores the review trigger', async () => {
    const { fixture, root, rendered, button, leads } = setup();
    await rendered(); button('Start review')!.click(); await rendered();
    const walk = () => root.querySelector('ex-lead-review-walk')!;
    expect(walk().querySelector('h3')?.textContent).toBe('Review 1 of 2');
    expect(document.activeElement).toBe(walk().querySelector('h3'));
    walk().dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })); await rendered();
    expect(walk().textContent).toContain('Retry handling');
    button('Request changes')!.click(); await rendered();
    const field = root.querySelector('textarea')!;
    field.value = 'Add a retry test'; field.dispatchEvent(new Event('input'));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    await rendered(); expect(walk().querySelector('h3')?.textContent).toBe('Review 2 of 2');
    button('Send to agent')!.click(); await rendered();
    expect(leads.messageAgent).toHaveBeenCalledWith(13, 'Add a retry test', 7);
    button('Finish review')!.click(); await rendered(); button('Back to all changes')!.click(); await rendered();
    expect(root.querySelector('ex-lead-review-walk')).toBeNull();
    expect(document.activeElement).toBe(button('Start review'));
    fixture.componentRef.setInput('startReview', 1); await rendered();
    expect(walk().querySelector('h3')?.textContent).toBe('Review 1 of 2');
  });
});
