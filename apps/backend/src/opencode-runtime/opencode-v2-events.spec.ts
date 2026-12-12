/* eslint-disable @typescript-eslint/require-await */
import type {
  OpenCodeClient as NativeClient,
  SessionMessageAssistant,
  SessionMessageInfo,
  V2Event,
} from '@opencode/client';
import type { Event } from '@opencode-ai/sdk/v2/client';
import { OpenCodeV2Events } from './opencode-v2-events.js';
import { v2Message } from './opencode-v2-mapping.js';

const assistant: SessionMessageInfo = {
  type: 'assistant',
  id: 'm',
  agent: 'build',
  model: { providerID: 'test', id: 'model' },
  time: { created: 1 },
  content: [
    {
      type: 'tool',
      id: 't',
      name: 'read',
      time: { created: 1, ran: 2 },
      state: { status: 'running', input: { path: 'fixture' } },
    },
  ],
};
/** A saved step in progress with the given blocks. */
const savedStep = (content: SessionMessageAssistant['content']): SessionMessageAssistant => ({
  type: 'assistant', id: 'step', agent: 'build', model: { providerID: 'test', id: 'model' }, time: { created: 1 }, content,
});
const success = {
  id: 'e',
  created: 3,
  type: 'session.tool.success',
  data: {
    sessionID: 's',
    assistantMessageID: 'm',
    id: 't',
    content: [{ type: 'text', text: 'result' }],
    executed: true,
  },
} as V2Event;
async function collect(
  adapter: OpenCodeV2Events,
  events: V2Event[],
): Promise<Event[]> {
  const result: Event[] = [];
  for await (const event of adapter.stream(
    (async function* () {
      yield* events;
    })(),
  ))
    result.push(event);
  return result;
}

describe('OpenCode native event recovery', () => {
  it('streams a background handoff at its saved identity and treats a user interruption as an abort', async () => {
    const adapter = new OpenCodeV2Events({} as NativeClient, '/repo');
    const events = await collect(adapter, [
      {
        id: 'notice',
        created: 3,
        type: 'session.inbox.enqueued',
        durable: { aggregateID: 'parent', seq: 4, version: 1 },
        data: {
          sessionID: 'parent',
          inboxID: 'saved-handoff',
          item: {
            type: 'synthetic',
            delivery: 'steer',
            payload: {
              text: 'Ready',
              metadata: {
                source: 'subagent',
                childID: 'ses_child',
                state: 'completed',
              },
            },
          },
        },
      },
      {
        id: 'delivered',
        created: 3,
        type: 'session.inbox.delivered',
        durable: { aggregateID: 'parent', seq: 5, version: 1 },
        data: { sessionID: 'parent', inboxID: 'saved-handoff' },
      },
      {
        id: 'stopped',
        created: 4,
        type: 'session.execution.interrupted',
        durable: { aggregateID: 'parent', seq: 5, version: 1 },
        data: { sessionID: 'parent', reason: 'user' },
      },
    ]);
    expect(events).toMatchObject([
      {
        type: 'message.updated',
        properties: { info: { id: 'saved-handoff' } },
      },
      {
        type: 'message.part.updated',
        properties: { part: { id: 'saved-handoff:text', synthetic: true } },
      },
      {
        type: 'session.error',
        properties: { error: { name: 'MessageAbortedError' } },
      },
    ]);
  });
  it('places a child handoff at its delivery, after prose the parent wrote meanwhile', async () => {
    // Sequence observed live with OpenCode 2.4.3: the child finishes while the parent's
    // "still pending" step runs; the saved synthetic message follows that step.
    const durable = (seq: number) => ({
      aggregateID: 'parent',
      seq,
      version: 1,
    });
    const enqueued = (inboxID: string, created: number, sessionID = 'parent') =>
      ({
        id: 'enqueue-' + inboxID,
        created,
        type: 'session.inbox.enqueued',
        durable: durable(created),
        data: {
          sessionID,
          inboxID,
          item: {
            type: 'synthetic',
            delivery: 'steer',
            payload: {
              text: 'Result ' + inboxID,
              metadata: {
                source: 'subagent',
                childID: 'ses_child',
                state: 'completed',
              },
            },
          },
        },
      }) as V2Event;
    const adapter = new OpenCodeV2Events({} as NativeClient, '/repo');
    const events = await collect(adapter, [
      enqueued('handoff', 10),
      enqueued('withdrawn', 11),
      enqueued('child-own', 12, 'ses_child'),
      {
        id: 'step',
        created: 13,
        type: 'session.step.started',
        durable: durable(13),
        data: {
          sessionID: 'parent',
          assistantMessageID: 'prose',
          agent: 'build',
          started: 13,
          model: { id: 'model', providerID: 'provider' },
        },
      } as V2Event,
      {
        id: 'text',
        created: 14,
        type: 'session.text.started',
        durable: durable(14),
        data: { sessionID: 'parent', assistantMessageID: 'prose', ordinal: 0 },
      } as V2Event,
      {
        id: 'cancel',
        created: 15,
        type: 'session.inbox.cancelled',
        durable: durable(15),
        data: { sessionID: 'parent', inboxID: 'withdrawn' },
      } as V2Event,
      {
        id: 'deliver',
        created: 16,
        type: 'session.inbox.delivered',
        durable: durable(16),
        data: { sessionID: 'parent', inboxID: 'handoff' },
      } as V2Event,
      {
        id: 'again',
        created: 17,
        type: 'session.inbox.delivered',
        durable: durable(17),
        data: { sessionID: 'parent', inboxID: 'handoff' },
      } as V2Event,
      {
        id: 'child-idle',
        created: 18,
        type: 'session.idle',
        durable: durable(18),
        data: { sessionID: 'ses_child' },
      } as V2Event,
    ]);
    expect(
      events.map((event) =>
        event.type === 'message.updated'
          ? 'message:' + event.properties.info.id
          : event.type === 'message.part.updated'
            ? 'part:' + event.properties.part.id
            : event.type,
      ),
    ).toEqual([
      'message:prose',
      'part:prose:0',
      'message:handoff',
      'part:handoff:text',
      'message:child-own',
      'part:child-own:text',
      'session.status',
    ]);
    expect(events[2]).toMatchObject({
      properties: { info: { id: 'handoff', time: { created: 16 } } },
    });
    expect(events[4]).toMatchObject({
      properties: { info: { sessionID: 'ses_child', time: { created: 18 } } },
    });
  });
  it('gives live blocks the saved block identities when ordinals are per kind', async () => {
    // Real OpenCode 2.4.3 sequence: reasoning and the following text both use ordinal 0 live,
    // while the saved step stores them as blocks 0 and 1.
    const block = (
      type: string,
      ordinal: number,
      created: number,
      text?: string,
    ) =>
      ({
        id: type + ordinal + created,
        created,
        type,
        durable: { aggregateID: 'parent', seq: created, version: 1 },
        data: {
          sessionID: 'parent',
          assistantMessageID: 'step',
          ordinal,
          ...(type.endsWith('.delta')
            ? { delta: text }
            : type.endsWith('.ended')
              ? { text }
              : {}),
        },
      }) as V2Event;
    const adapter = new OpenCodeV2Events({} as NativeClient, '/repo');
    const events = await collect(adapter, [
      block('session.reasoning.started', 0, 1),
      block('session.reasoning.ended', 0, 2, ''),
      block('session.text.started', 0, 3),
      block('session.text.delta', 0, 4, 'Same'),
      block('session.text.ended', 0, 5, 'Same'),
      {
        id: 'tool',
        created: 6,
        type: 'session.tool.input.started',
        durable: { aggregateID: 'parent', seq: 6, version: 1 },
        data: {
          sessionID: 'parent',
          assistantMessageID: 'step',
          id: 'call',
          name: 'read',
        },
      } as V2Event,
      block('session.text.started', 1, 7),
      block('session.text.ended', 1, 8, 'Same'),
    ]);
    const live = events.flatMap((event) =>
      event.type === 'message.part.updated'
        ? [[event.properties.part.id, event.properties.part.type]]
        : event.type === 'message.part.delta'
          ? [[event.properties.partID, 'delta']]
          : [],
    );
    expect(live).toEqual([
      ['step:0', 'reasoning'],
      ['step:0', 'reasoning'],
      ['step:1', 'text'],
      ['step:1', 'delta'],
      ['step:1', 'text'],
      ['call', 'tool'],
      ['step:3', 'text'],
      ['step:3', 'text'],
    ]);
    const saved = v2Message(
      'parent',
      savedStep([
        { type: 'reasoning', text: '' },
        { type: 'text', text: 'Same' },
        {
          type: 'tool',
          id: 'call',
          name: 'read',
          time: { created: 6, ran: 6 },
          state: { status: 'running', input: {}, metadata: {} },
        },
        { type: 'text', text: 'Same' },
      ]),
    )!;
    expect(saved.parts.map((part) => [part.id, part.type])).toEqual([
      ['step:0', 'reasoning'],
      ['step:1', 'text'],
      ['call', 'tool'],
      ['step:3', 'text'],
    ]);
  });
  it('continues a restored step in progress at its saved block position', async () => {
    const adapter = new OpenCodeV2Events({} as NativeClient, '/repo');
    adapter.hydrate([
      v2Message(
        'parent',
        savedStep([
          { type: 'reasoning', text: 'Plan' },
          { type: 'text', text: 'Partial' },
        ]),
      )!,
    ]);
    const events = await collect(adapter, [
      {
        id: 'delta',
        created: 9,
        type: 'session.text.delta',
        durable: { aggregateID: 'parent', seq: 9, version: 1 },
        data: {
          sessionID: 'parent',
          assistantMessageID: 'step',
          ordinal: 0,
          delta: ' answer',
        },
      } as V2Event,
    ]);
    expect(events).toMatchObject([
      {
        type: 'message.part.delta',
        properties: { partID: 'step:1', delta: ' answer' },
      },
    ]);
  });
  it('finishes tools seeded by restored history without another network request', async () => {
    const get = jest.fn();
    const adapter = new OpenCodeV2Events(
      { session: { message: { get } } } as unknown as NativeClient,
      '/repo',
    );
    adapter.hydrate([v2Message('s', assistant)!]);
    const events = await collect(adapter, [success]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 't',
          tool: 'read',
          state: {
            status: 'completed',
            input: { path: 'fixture' },
            output: 'result',
          },
        },
      },
    });
    expect(get).not.toHaveBeenCalled();
  });
  it('recovers a missed tool start with a single scoped message lookup', async () => {
    const get = jest.fn(async () => assistant);
    const adapter = new OpenCodeV2Events(
      { session: { message: { get } } } as unknown as NativeClient,
      '/repo',
    );
    const events = await collect(adapter, [success]);
    expect(get).toHaveBeenCalledWith({ sessionID: 's', messageID: 'm' });
    expect(events[0]).toMatchObject({
      type: 'message.part.updated',
      properties: { part: { id: 't', state: { status: 'completed' } } },
    });
  });
  it('recovers usage when the step start was missed and exposes failed steps', async () => {
    const get = jest.fn(async () => assistant);
    const adapter = new OpenCodeV2Events(
      { session: { message: { get } } } as unknown as NativeClient,
      '/repo',
    );
    const tokens = {
      input: 10,
      output: 2,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    };
    const events = await collect(adapter, [
      {
        id: 'end',
        created: 3,
        type: 'session.step.ended',
        data: { sessionID: 's', assistantMessageID: 'm', cost: 1, tokens },
      } as V2Event,
      {
        id: 'failure',
        created: 4,
        type: 'session.step.failed',
        data: {
          sessionID: 's',
          assistantMessageID: 'm',
          error: { message: 'Filtered response' },
        },
      } as V2Event,
    ]);
    expect(events[0]).toMatchObject({
      type: 'message.updated',
      properties: { info: { tokens, cost: 1, time: { completed: 3 } } },
    });
    expect(events[1]).toMatchObject({
      type: 'message.updated',
      properties: {
        info: { error: { data: { message: 'Filtered response' } } },
      },
    });
  });
});
