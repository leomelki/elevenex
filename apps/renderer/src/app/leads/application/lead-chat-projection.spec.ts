import { describe, expect, it } from 'vitest';
import type { SessionChatItem } from '@elevenex/shared';
import { chatExchanges } from '../../session-chat/session-chat-transcript';
import type { ChatExchange } from '../../conversation';
import { LeadChatProjection, placedDecisions, wakeEvents } from './lead-chat-projection';

const turn = (id: string, lead?: ChatExchange['lead'], status: ChatExchange['status'] = 'done'): ChatExchange =>
  ({ id, prompt: '', status, steps: [], answer: `Answer ${id}\nmore`, ...(lead ? { lead } : {}) });
const silent = (id: string, kind = 'task_started'): ChatExchange['lead'] =>
  ({ update: { notable: false, events: [{ id: Number(id.replace(/\D/g, '')) || 1, kind, taskId: 3, sessionId: 30, title: 'Retries', summary: `${id} done`, at: '2020-01-01T00:00:00Z' }], actions: ['answered'] } });

describe('LeadChatProjection', () => {
  it('keeps live and saved final answers complete, with one copy through compact/raw overlap', () => {
    const row = (id: string, kind: SessionChatItem['kind'], text: string): SessionChatItem => ({
      id, kind, text, timestamp: '2026-11-18T12:00:00Z', toolId: null, toolName: null, toolKind: null,
      input: '', error: false, truncated: false,
    });
    const text = 'Ready for review.\n\n' + 'Long reply '.repeat(60) + '[Open](https://example.test)';
    const prompt = { ...row('wake', 'user', 'Private lead instructions'), leadUpdate: silent('7')!.update };
    const first = { ...row('first', 'assistant', text), assistantPhase: 'final' as const };
    const later = { ...row('second', 'assistant', 'A different delivery'), assistantPhase: 'final' as const };
    const compact = { ...prompt, completedTurn: { revision: 'a'.repeat(64), endId: 'first', reply: [first],
      beforeReply: 1, total: 1, counts: { read: 1 }, failures: 0 } };
    const work = row('secret', 'thinking', 'Private reasoning');
    const projection = new LeadChatProjection();
    for (const history of [[prompt, work, first], [compact], [compact, work, first]]) {
      const turns = chatExchanges([...history, row('next', 'user', 'What else?'), later], null, new Set());
      for (const status of ['live', 'done'] as const) {
        const rendered = projection.project([{ ...turns[0]!, status }, turns[1]!]);
        expect(rendered.map(item => item.answer)).toEqual([text, later.text]);
        expect(rendered[0]).toMatchObject({ prompt: '', answerPhase: 'final', projection: { before: true, navigationLabel: 'Retries' } });
        expect(JSON.stringify(rendered)).not.toContain('Private');
      }
    }
    const resumed = projection.project(chatExchanges([prompt, first, work, later], null, new Set()));
    expect(resumed[0]?.answer).toBe(text + '\n\n' + later.text);
    expect(resumed[0]?.steps).toEqual([]);
  });

  it('keeps standalone tool media, inspected image references, typed agent replies and link destinations', () => {
    const media = [{ path: 'report.webm', caption: 'Walkthrough' }];
    const images = [{ path: 'details.png', caption: 'Screen', itemId: 'image-result', mediaId: '0' }];
    const agentReply = { sender: { kind: 'native' as const, title: 'Review' }, delivery: 'completed' as const,
      text: '**Passed** [Details](https://example.test)', truncated: false };
    const [projected] = new LeadChatProjection().project([{ ...turn('a', silent('a')), answer: '', steps: [
      { id: 'tool', kind: 'tool', output: 'Private receipt', media },
      { id: 'image', kind: 'read', images, detail: 'Private input' },
      { id: 'report', kind: 'note', agentReply, text: 'Private notice' },
    ] }]);
    expect(projected?.projection?.replace).toBeUndefined();
    expect(projected?.steps).toMatchObject([
      { id: 'tool', media, inlineResult: true }, { id: 'image', images },
      { id: 'report', agentReply, inlineResult: true },
    ]);
    expect(JSON.stringify(projected?.steps)).not.toContain('Private');
    expect(projected?.steps[1]?.inlineResult).toBeUndefined();
  });

  it('retains unclassified assistant prose, failures and handoffs, folding only routine activity', () => {
    const progress = { ...turn('progress', silent('progress')), answerPhase: 'commentary' as const };
    const projected = new LeadChatProjection().project([
      progress, { ...progress, id: 'more' }, turn('unmarked', silent('unmarked')),
      { ...turn('failed', silent('failed'), 'failed'), answer: '' },
      { ...turn('report', silent('report', 'completed')), answer: '' },
    ]);
    expect(projected[0]?.projection?.group).toHaveLength(2);
    expect(projected[1]?.projection?.hidden).toBe(true);
    expect(projected.slice(2).every(item => item.projection?.before)).toBe(true);
  });

  it('offers only operation names and status on disclosure, never raw arguments, evidence or messages to the lead', () => {
    const [exchange] = new LeadChatProjection().project([{ ...turn('u'), steps: [
      { id: 'read', kind: 'tool', status: 'failed', verb: 'Read session', detail: 'private', output: 'private' },
      { id: 'meta', kind: 'note', text: 'private' },
      { id: 'unknown', kind: 'tool', verb: 'private', meta: 'private', status: 'running' },
    ] }]);
    expect(exchange?.steps).toEqual([
      { id: 'read', kind: 'tool', status: 'failed', verb: 'Read session' },
      { id: 'unknown', kind: 'tool', status: 'running', verb: 'Agent action' },
    ]);
    const events = wakeEvents({ notable: false, events: [
      { id: 1, kind: 'agent_message', summary: 'private', at: '' },
      { id: 2, kind: 'asked', summary: 'Continue?. Use lead_board and answer_agent for action private', at: '' },
      { id: 3, kind: 'completed', summary: 'Ready\nAll 11 tests passed', at: '' },
    ] });
    expect(JSON.stringify(events)).not.toContain('private');
    expect(events[1]?.summary).toBe('Continue?');
    expect(events[2]?.report).toContain('All 11 tests passed');
  });

  it('gives a proposed plan a single decision even when both markers carry its ID', () => {
    const plan = { decisionId: 9, proposed: true, entries: [] };
    const [first, second] = new LeadChatProjection().project([turn('a', { plan, decisionIds: [9] }), turn('b', { plan })]);
    expect(first?.lead?.decisionIds).toEqual([9]);
    expect([...placedDecisions([first!, second!])]).toEqual([[9, 'a']]);
  });

  it('keeps ordinary lead prompts and replies intact', () => {
    const exchanges = [turn('a'), turn('b')];
    expect(new LeadChatProjection().project(exchanges).map(row => row.answer)).toEqual(exchanges.map(row => row.answer));
  });

  it('folds a run of silent updates into one Activity row and lets a notable update split it', () => {
    const projection = new LeadChatProjection();
    const exchanges = [
      turn('you'),
      ...Array.from({ length: 6 }, (_, index) => ({ ...turn('u' + index, silent('u' + index)), answer: '' })),
      turn('decision', { update: { notable: true, events: [{ id: 99, kind: 'asked', summary: 'Keep a shim?', at: '2020-01-01T00:00:00Z' }] } }),
      ...Array.from({ length: 6 }, (_, index) => ({ ...turn('v' + index, silent('v' + index)), answer: '' })),
    ];
    const projected = projection.project(exchanges);
    const shown = projected.filter(exchange => !exchange.projection?.hidden);
    expect(shown.map(exchange => exchange.id)).toEqual(['you', 'u0', 'decision', 'v0']);
    expect(projected[1]!.projection).toMatchObject({ replace: true });
    expect(projected[1]!.projection?.group).toHaveLength(6);
    expect(projected[7]!.projection).toMatchObject({ before: true });
    const activity = projection.activityFor(projected[1]!);
    expect(activity).toHaveLength(6);
    expect(activity[0]).toMatchObject({ id: 'u0', answer: '', actions: ['answered'], events: [{ kind: 'started', task: { taskId: '3', title: 'Retries' }, sessionId: '30' }] });
    // Stable identities across re-projection keep OnPush rows and Activity inputs still.
    const again = projection.project(exchanges);
    expect(again[1]).toBe(projected[1]);
    expect(projection.activityFor(again[1]!)).toBe(activity);
  });

  it('keeps a live update in full and puts plans and goals after their turn', () => {
    const plan = { proposed: true, decisionId: 4, entries: [{ entryKey: 'retries', title: 'Idempotent retries' }] };
    const projected = new LeadChatProjection().project([turn('live', silent('live'), 'live'), turn('plan', { plan })]);
    expect(projected[0]!.projection).toMatchObject({ before: true });
    expect(projected[1]!.projection).toMatchObject({ after: true });
  });

  it('shows a hand-over turn as its divider in place of the prompt, then the lead reply', () => {
    const continuation = { fromSessionId: 70, note: 'Focus on the API.' };
    const projected = new LeadChatProjection().project([turn('handover', { continuation }), turn('next')]);
    expect(projected[0]!.projection).toMatchObject({ before: true });
    expect(projected[0]!.lead?.continuation).toEqual(continuation);
    expect(projected[1]!.projection?.before).toBeUndefined();
  });
});
