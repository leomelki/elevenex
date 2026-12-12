import { describe, expect, it } from 'vitest';
import { combineSignals, entrySignal, leadSignal } from './lead-signal';
import { progressLabel } from './lead-progress.component';
import type { LeadEntryView, LeadRowView } from './lead.models';

const entry = (patch: Partial<LeadEntryView>): LeadEntryView => ({ entryKey: 'e', title: 'Entry', stage: 'working', taskId: 't', ...patch });
const lead: LeadRowView = {
  id: 'l', title: 'Checkout revamp', project: { name: 'Payments' }, health: 'ok', goal: 'working', thinking: false,
  decisions: 0, working: 0, readyForReview: 0, unread: false, caption: 'Planning the work',
};

describe('lead signals', () => {
  it('shows one signal per entry in the fixed priority', () => {
    const all = entry({ waitingOn: 'you', execution: 'failed', unread: true, stage: 'ready', pr: '#1' });
    expect(entrySignal(all, 'Lead').kind).toBe('attention');
    expect(entrySignal({ ...all, waitingOn: 'none' }, 'Lead').kind).toBe('failed');
    expect(entrySignal(entry({ execution: 'running', elapsed: '6m', waitingOn: 'lead', unread: true }), 'Lead'))
      .toEqual({ kind: 'running', trailing: '6m', label: 'Working for 6m' });
    expect(entrySignal(entry({ execution: 'quiet', quietFor: '14m' }), 'Lead'))
      .toEqual({ kind: 'quiet', trailing: 'quiet 14m', label: 'No activity for 14m; nothing running' });
    expect(entrySignal(entry({ execution: 'idle', waitingOn: 'lead', unread: true }), 'Checkout revamp'))
      .toEqual({ kind: 'asked', label: 'Waiting for Checkout revamp to answer' });
    expect(entrySignal(entry({ execution: 'idle', unread: true, stage: 'ready', pr: '#1931' }), 'Lead').kind).toBe('unread');
    expect(entrySignal(entry({ execution: 'idle', stage: 'ready', pr: '#1931' }), 'Lead'))
      .toEqual({ kind: 'review', trailing: '#1931', label: 'Pull request #1931 ready for review' });
    expect(entrySignal(entry({ execution: 'idle', stage: 'merged' }), 'Lead')).toEqual({ kind: 'done', label: 'Merged' });
  });

  it('keeps a long command running rather than quiet, and words planned entries by their reason', () => {
    expect(entrySignal(entry({ execution: 'running', longCommand: { command: 'pnpm test', elapsed: '22m' } }), 'Lead'))
      .toEqual({ kind: 'running', trailing: '22m', label: 'Running pnpm test for 22m' });
    const titles = new Map([['retries', 'Idempotent retries'], ['coupons', 'Coupons']]);
    const titleOf = (key: string) => titles.get(key);
    expect(entrySignal(entry({ stage: 'planned', taskId: null }), 'Lead', titleOf)).toMatchObject({ kind: 'planned', trailing: 'next' });
    expect(entrySignal(entry({ stage: 'queued', taskId: null, waitingOn: 'task', after: ['retries'] }), 'Lead', titleOf))
      .toEqual({ kind: 'planned', trailing: 'waits for Idempotent retries', label: 'Planned, after Idempotent retries' });
    expect(entrySignal(entry({ stage: 'queued', taskId: null, waitingOn: 'task', after: ['retries', 'coupons'] }), 'Lead', titleOf))
      .toMatchObject({ trailing: 'waits for 2', label: 'Planned, after Idempotent retries and Coupons' });
    expect(entrySignal(entry({ stage: 'queued', taskId: null, waitingOn: 'slot', queueReason: '6 of 6 running' }), 'Lead'))
      .toMatchObject({ trailing: 'queued · 6 of 6 running' });
  });

  it('aggregates a lead row: decisions, then its own health, then working, unread, PRs and done', () => {
    expect(leadSignal({ ...lead, decisions: 2, health: 'stuck', working: 3 })).toMatchObject({ kind: 'attention', count: 2 });
    expect(leadSignal({ ...lead, health: 'stuck', working: 3 }).kind).toBe('running');
    expect(leadSignal({ ...lead, health: 'failed', working: 3 })).toEqual({ kind: 'failed', label: 'Lead error' });
    expect(leadSignal({ ...lead, working: 3, unread: true })).toMatchObject({ kind: 'running', count: 3 });
    expect(leadSignal({ ...lead, unread: true, readyForReview: 2 }).kind).toBe('unread');
    expect(leadSignal({ ...lead, readyForReview: 2 })).toMatchObject({ kind: 'review', trailing: '2 PRs' });
    expect(leadSignal({ ...lead, goal: 'done' }).kind).toBe('done');
    expect(combineSignals([leadSignal({ ...lead, decisions: 2 }), leadSignal({ ...lead, working: 9 }), leadSignal({ ...lead, unread: true })]))
      .toEqual({ attention: 2, failed: 0, running: 9, unread: true });
  });

  it('labels progress with done first and omits a zero ready part; Ready for review is never Done', () => {
    const entries = [
      entry({ entryKey: 'a', stage: 'merged', execution: 'idle' }),
      entry({ entryKey: 'b', stage: 'ready', execution: 'idle', pr: '#2' }),
      entry({ entryKey: 'c', stage: 'ready', execution: 'idle', pr: '#3' }),
      entry({ entryKey: 'd', stage: 'planned', taskId: null }),
    ];
    expect(progressLabel(entries, 'Lead')).toBe('1 of 4 done · 2 ready');
    expect(progressLabel(entries.slice(0, 1), 'Lead')).toBe('1 of 1 done');
  });
});
