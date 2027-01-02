import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { LeadCard } from '@elevenex/shared';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceToolAccess } from '../workspace/workspace-tool-access';
import { cardView } from './goal-view';
import { LeadOutlineComponent } from './lead-outline.component';
import { LeadStore } from './lead.store';

describe('Goals in the sidebar', () => {
  it('shows what only a person can help under its goal, also while its tasks are folded', () => {
    const card: LeadCard = { task: 1, session: 3, project: 4, title: 'Ship', next: '', revision: 3, paused: false, children: [], done: 0, question: null,
      support: [9, 12, 15], troubles: [{ task: 9, repo: 'api', kind: 'setup' }, { task: 12, repo: 'kit', kind: 'left' }] };
    const workspace = { selected: signal(null), taskRecord: vi.fn(() => ({ state: 'failed' })), openEmptyTask: vi.fn() }, visit = vi.fn();
    const store = { workspace, creating: signal(false), assigned: () => undefined, beginning: () => [], begins: () => null, visible: () => [card], cards: () => [card], view: () => ({ replaced: [] }), more: () => false,
      older: () => [], project: () => 'all', projectFor: () => undefined, summary: () => cardView(card, false, 0), atWork: () => false, current: () => null, rows: () => [] };
    TestBed.configureTestingModule({ imports: [LeadOutlineComponent], providers: [{ provide: LeadStore, useValue: store }, { provide: WorkspaceToolAccess, useValue: { visit } }] });
    const fixture = TestBed.createComponent(LeadOutlineComponent);
    fixture.detectChanges();
    const rows = [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('.trouble')];
    expect(rows.map(row => row.textContent?.trim())).toEqual(['Setup failed in api', 'Copy of kit left open']);
    rows[0]!.click();
    expect(workspace.openEmptyTask).toHaveBeenCalledExactlyOnceWith('9');
    expect(visit).not.toHaveBeenCalled();
    rows[1]!.click();
    expect(visit).toHaveBeenLastCalledWith({ taskId: 12, tool: 'changes' });
    // It is not in the list that was read, so only the panel can show it.
    workspace.taskRecord.mockReturnValue(null!);
    rows[0]!.click();
    expect(visit).toHaveBeenLastCalledWith({ taskId: 9, tool: 'changes' });
  });
});
