import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { LeadDecision, LeadSummary } from '@elevenex/shared';
import type { Project, TaskOutline } from '../../tasks';
import type { TaskOwner } from '../../workspace/workspace.store';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { DecisionsStore } from './decisions.store';
import { LeadsStore } from './leads.store';
import { LeadsWorkspace } from './leads-workspace';

const ownTask: TaskOutline = { id: '1', title: 'Your task', sessions: [{ id: '10', title: 'Asks you', status: 'attention' }] };
const ledTask: TaskOutline = { id: '3', title: 'Remove v1 coupons', sessions: [{ id: '30', title: 'Asks its lead', status: 'attention' }] };
const lead = { id: 7, projectId: 1, title: 'Checkout revamp', state: 'active', health: 'stuck', working: 2, updatedAt: '2020-01-01T09:00:00Z' } as const;
const decision = { id: 12, leadId: 7, leadTitle: 'Checkout revamp', projectId: 1, taskId: 3, sourceSessionId: 30, kind: 'question', question: 'Keep a shim?',
  escalatedBy: 'lead', version: 1, createdAt: '2020-01-01T08:00:00Z' } as const;

function setup(enabled: boolean) {
  const tasks = signal<readonly TaskOutline[]>([ownTask, ledTask]);
  const owners = signal<ReadonlyMap<string, TaskOwner>>(new Map([['3', { leadId: 7, version: 1 }]]));
  const summaries = signal<readonly Partial<LeadSummary>[]>([lead]);
  TestBed.configureTestingModule({ providers: [LeadsWorkspace,
    { provide: WorkspaceStore, useValue: { tasks, projects: signal<readonly Project[]>([]), activeProject: signal('all'), repositories: signal([]), sessionFacts: signal(new Map()) } },
    { provide: LeadsStore, useValue: { enabled: signal(enabled), owners, details: signal(new Map()), summaries, selectedDetail: signal(null) } },
    { provide: DecisionsStore, useValue: { open: signal<readonly Partial<LeadDecision>[]>([decision]), visibleCount: (_id: number, count: number) => count } },
  ] });
  return { model: TestBed.inject(LeadsWorkspace), owners, summaries };
}

afterEach(() => TestBed.resetTestingModule());

describe('LeadsWorkspace', () => {
  it('keeps lead-owned tasks out of your list when Leads are off', () => {
    const { model } = setup(false);
    expect(model.ownTasks().map(task => task.id)).toEqual(['1']);
    expect(model.needsYou()).toEqual([]);
  });

  it('moves led tasks under their lead and merges Needs you oldest first', () => {
    const { model, owners, summaries } = setup(true);
    expect(model.ownTasks().map(task => task.id)).toEqual(['1']);
    expect([...model.ledTasks().keys()]).toEqual(['3']);
    // Only the escalated question and the person's own session are actionable.
    expect(model.needsYou().map(item => item.key)).toEqual(['decision:12', 'attention:1:10']);
    expect(model.runningSummary()).toBe('1 lead, 2 agents working');
    // Neither a missing page nor an owner outside the loaded window changes ownership.
    summaries.set([]);
    expect(model.ownTasks().map(task => task.id)).toEqual(['1']);
    summaries.set([lead]);
    owners.set(new Map([['3', { leadId: 99, version: 1 }]]));
    expect(model.ownTasks().map(task => task.id)).toEqual(['1']);
    expect(model.ledTasks().size).toBe(0);
    owners.set(new Map());
    expect(model.ownTasks().map(task => task.id)).toEqual(['1', '3']);
    expect(model.needsYou().map(item => item.key)).toContain('attention:3:30');
  });
});
