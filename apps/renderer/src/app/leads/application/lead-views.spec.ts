import { describe, expect, it } from 'vitest';
import type { LeadDecision, LeadPlanEntry } from '@elevenex/shared';
import type { TaskOutline } from '../../tasks';
import type { ChatExchange } from '../../conversation';
import { placedDecisions, LeadChatProjection } from './lead-chat-projection';
import { decisionView, isLeadHealthAlert, leadEntryView } from './lead-views';

const decision: LeadDecision = {
  id: 20, leadId: 7, leadTitle: 'Checkout revamp', projectId: 1, entryId: null, taskId: 3, sourceSessionId: 30,
  kind: 'approval', question: 'May I merge?', options: [], state: 'open', briefId: null, version: 1, escalatedBy: 'lead',
  withdrawReason: null, answer: null, delivery: 'pending', createdAt: '2020-01-01T00:00:00Z', answeredAt: null,
};
const entry: LeadPlanEntry = {
  id: 1, entryKey: 'retries', position: 0, title: 'Idempotent retries', brief: '', doneWhen: '', reportSpec: '', scope: [], after: [],
  base: 'default', origin: 'planned', taskId: 3, agentSessionId: 30, ownershipVersion: 1, stage: 'ready', queueReason: null,
  lastReport: null, branch: 'feat/retries', baseCommit: null, pr: { number: 1931, url: 'https://example.test/pr/1931', state: 'open' },
};
const task: TaskOutline = { id: '3', title: 'Idempotent retries', sessions: [{ id: '30', title: 'Agent', status: 'running' }] };

describe('lead views', () => {
  it('can review a task approval without a source session and only links to HTTP(S) pull requests', () => {
    expect(decisionView({ ...decision, sourceSessionId: null }, null, [], []).reviewTaskId).toBe('3');
    const context = { tasks: new Map(), facts: new Map(), now: 0 };
    expect(leadEntryView(entry, [entry], context).prUrl).toBe(entry.pr?.url);
    const invalid = { ...entry, pr: { ...entry.pr!, url: 'javascript:noop()' } };
    expect(leadEntryView(invalid, [invalid], context).prUrl).toBeUndefined();
  });
  it('scopes brief files and saved artefacts to the source task, keeping foreign or unsafe targets inert', () => {
    const view = decisionView(decision, { id: 1, title: 'Checks', leadId: decision.leadId, version: 1,
      source: 'Tests', summary: 'Ready', evidence: [
        { kind: 'file', label: 'src/auth.ts' }, { kind: 'file', label: 'unsafe', target: '../other.txt' },
        { kind: 'artefact', label: 'Client', target: 'elevenex-artefact:3/report@2' },
        { kind: 'artefact', label: 'Other', target: 'elevenex-artefact:7/report@3' },
      ] }, [], []);
    expect(view.brief?.evidence.map(item => item.resource)).toEqual([
      { taskId: 3, path: 'src/auth.ts' }, undefined,
      { taskId: 3, artefact: { taskId: 3, id: 'report', revision: 2 } }, undefined,
    ]);
  });

  it('uses the engine-checked approval target and marks merges deliberate', () => {
    const merge = decisionView({ ...decision, approvalAction: { action: 'merge', target: '#1931 into main', summary: '3 files · checks passed' } }, null, [], []);
    expect(merge.approval).toMatchObject({ action: 'Merge #1931 into main', consequence: expect.stringContaining('Squash'), summary: '3 files · checks passed', primaryLabel: 'Merge #1931', deliberate: true });
    const push = decisionView({ ...decision, approvalAction: { action: 'push', target: 'feat/retries', summary: '2 commits' } }, null, [], []);
    expect(push.approval?.deliberate).toBe(false);
    // Without a checked target, nothing is treated as one-keystroke safe.
    expect(decisionView(decision, null, [], []).approval?.deliberate).toBe(true);
  });

  it('shows linked review status, quiet agents, long commands and routed questions', () => {
    const now = Date.parse('2020-01-01T01:00:00Z');
    const context = (facts: Parameters<typeof leadEntryView>[2]['facts']) => ({ tasks: new Map([['3', task]]), facts, now });
    expect(leadEntryView(entry, [entry], context(new Map()))).toMatchObject({ pr: '#1931', execution: 'running', waitingOn: 'none' });
    expect(leadEntryView(entry, [entry], context(new Map([[30, { quietSinceMs: now - 14 * 60_000 }]])))).toMatchObject({ execution: 'quiet', quietFor: '14m' });
    expect(leadEntryView(entry, [entry], context(new Map([[30, { longCommand: { command: 'pnpm test', startedAt: '2020-01-01T00:38:00Z' } }]]))))
      .toMatchObject({ longCommand: { command: 'pnpm test', elapsed: '22m' } });
    expect(leadEntryView(entry, [entry], context(new Map([[30, { waitingOn: 'lead' as const }]])))).toMatchObject({ waitingOn: 'lead' });
  });

  it('identifies legacy health cards while preserving escalated agent questions', () => {
    const legacy = { ...decision, kind: 'stuck', escalatedBy: 'elevenex' } as const;
    expect(isLeadHealthAlert({ ...legacy, taskId: null, sourceSessionId: null })).toBe(true);
    expect(isLeadHealthAlert(legacy)).toBe(false);
    expect(isLeadHealthAlert({ ...legacy, kind: 'question', taskId: null, sourceSessionId: null })).toBe(false);
  });
});

describe('inline decision placement', () => {
  const turn = (id: string, decisionIds?: number[]): ChatExchange => ({ id, prompt: '', status: 'done', steps: [], answer: '', ...(decisionIds ? { lead: { decisionIds } } : {}) });

  it('renders each decision once, in the first visible turn that raised it', () => {
    const projected = new LeadChatProjection().project([turn('a', [20]), turn('b', [20, 21]), turn('c')]);
    expect(projected[0]!.projection).toMatchObject({ after: true });
    expect([...placedDecisions(projected)]).toEqual([[20, 'a'], [21, 'b']]);
  });
});
