import { describe, expect, it } from 'vitest';
import type { ChatExchange } from '../../conversation';
import { LeadChatProjection } from './lead-chat-projection';

const turn = (id: string, lead?: ChatExchange['lead'], status: ChatExchange['status'] = 'done'): ChatExchange =>
  ({ id, prompt: '', status, steps: [], answer: `Answer ${id}\nmore`, ...(lead ? { lead } : {}) });
const silent = (id: string, kind = 'completed'): ChatExchange['lead'] =>
  ({ update: { notable: false, events: [{ id: Number(id.replace(/\D/g, '')) || 1, kind, taskId: 3, sessionId: 30, title: 'Retries', summary: `${id} done`, at: '2020-01-01T00:00:00Z' }], actions: ['answered'] } });

describe('LeadChatProjection', () => {
  it('leaves ordinary chats untouched', () => {
    const exchanges = [turn('a'), turn('b')];
    expect(new LeadChatProjection().project(exchanges)).toBe(exchanges);
  });

  it('folds a run of silent updates into one Activity row and lets a notable update split it', () => {
    const projection = new LeadChatProjection();
    const exchanges = [
      turn('you'),
      ...Array.from({ length: 6 }, (_, index) => turn('u' + index, silent('u' + index))),
      turn('decision', { update: { notable: true, events: [{ id: 99, kind: 'asked', summary: 'Keep a shim?', at: '2020-01-01T00:00:00Z' }] } }),
      ...Array.from({ length: 6 }, (_, index) => turn('v' + index, silent('v' + index))),
    ];
    const projected = projection.project(exchanges);
    const shown = projected.filter(exchange => !exchange.projection?.hidden);
    expect(shown.map(exchange => exchange.id)).toEqual(['you', 'u0', 'decision', 'v0']);
    expect(projected[1]!.projection).toMatchObject({ replace: true });
    expect(projected[1]!.projection?.group).toHaveLength(6);
    expect(projected[7]!.projection).toEqual({ before: true });
    const activity = projection.activityFor(projected[1]!);
    expect(activity).toHaveLength(6);
    expect(activity[0]).toMatchObject({ id: 'u0', answer: 'Answer u0', actions: ['answered'], events: [{ kind: 'reported', task: { taskId: '3', title: 'Retries' }, sessionId: '30' }] });
    // Stable identities across re-projection keep OnPush rows and Activity inputs still.
    const again = projection.project(exchanges);
    expect(again[1]).toBe(projected[1]);
    expect(projection.activityFor(again[1]!)).toBe(activity);
  });

  it('keeps a live update in full and puts plans and goals after their turn', () => {
    const plan = { proposed: true, decisionId: 4, entries: [{ entryKey: 'retries', title: 'Idempotent retries' }] };
    const projected = new LeadChatProjection().project([turn('live', silent('live'), 'live'), turn('plan', { plan })]);
    expect(projected[0]!.projection).toEqual({ before: true });
    expect(projected[1]!.projection).toEqual({ after: true });
  });

  it('shows a hand-over turn as its divider in place of the prompt, then the lead reply', () => {
    const continuation = { fromSessionId: 70, note: 'Focus on the API.' };
    const projected = new LeadChatProjection().project([turn('handover', { continuation }), turn('next')]);
    expect(projected[0]!.projection).toEqual({ before: true });
    expect(projected[0]!.lead?.continuation).toEqual(continuation);
    expect(projected[1]!.projection).toBeUndefined();
  });
});
