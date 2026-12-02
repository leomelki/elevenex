import {
  openCodeModel,
  openCodeMessageOutcome,
  openCodePartItems,
  openCodePermissionRules,
  openCodeQuestion,
  openCodeChildAssignment,
  withoutChildAssignmentEcho,
} from './opencode-transcript.js';
import type { ClaudeTranscriptItem } from '../claude-runtime/claude-runtime.types.js';
import { v2Message, v2Permissions } from './opencode-v2-mapping.js';
import type { Message, Part } from '@opencode-ai/sdk/v2/client';

describe('OpenCode protocol normalization', () => {
  it('preserves nested provider model ids and rejects ambiguous ids', () => {
    expect(openCodeModel('openrouter/anthropic/claude')).toEqual({
      providerID: 'openrouter',
      modelID: 'anthropic/claude',
    });
    expect(openCodeModel(null)).toBeUndefined();
    expect(() => openCodeModel('claude')).toThrow('provider/model');
  });
  it('uses stable text ids, preserves role, and exposes plan messages', () => {
    const info = {
      id: 'm',
      role: 'assistant',
      agent: 'plan',
      time: { created: 10 },
    } as Message;
    const part = {
      id: 'p',
      sessionID: 's',
      messageID: 'm',
      type: 'text',
      text: 'Plan',
    } as Part;
    expect(openCodePartItems(part, info)[0]).toMatchObject({
      id: 'p',
      kind: 'assistant',
      contentType: 'plan',
      sourceMessageId: 'm',
      content: 'Plan',
    });
    expect(
      openCodePartItems({ ...part, text: 'Plan updated' }, info)[0].id,
    ).toBe('p');
    expect(openCodePartItems({ ...part, ignored: true }, info)).toEqual([]);
  });
  it('normalizes OpenCode edit fields and returns exactly one call/result pair', () => {
    const part = {
      id: 'p',
      sessionID: 's',
      messageID: 'm',
      type: 'tool',
      tool: 'edit',
      callID: 'call',
      state: {
        status: 'completed',
        input: { filePath: 'a.ts', oldString: 'old', newString: 'new' },
        output: 'done',
        title: 'Edit',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    } as Part;
    const items = openCodePartItems(part);
    expect(items.map((item) => [item.id, item.kind])).toEqual([
      ['p', 'tool_use'],
      ['p:result', 'tool_result'],
    ]);
    expect(items[0].toolInput).toMatchObject({
      file_path: 'a.ts',
      old_string: 'old',
      new_string: 'new',
    });
  });
  it('preserves question identities and multiple selections', () => {
    const request = openCodeQuestion({
      id: 'q',
      sessionID: 's',
      questions: [
        {
          question: 'Choose',
          header: 'Choice',
          options: [{ label: 'A, B' }],
          multiple: true,
        },
      ],
    });
    expect(request.questions?.[0]).toMatchObject({
      id: '0',
      multiSelect: true,
      options: [{ label: 'A, B' }],
    });
  });
  it('exposes OpenCode native tasks while running and keeps background results out of user prompts', () => {
    const part = {
      id: 'p', sessionID: 'ses_parent', messageID: 'm', type: 'tool', tool: 'task', callID: 'call',
      state: { status: 'running', input: { description: 'Review', subagent_type: 'explore' },
        metadata: { sessionId: 'ses_reviewer', model: { providerID: 'local', modelID: 'worker' }, background: true },
        time: { start: 10 } },
    } satisfies Part;
    expect(openCodePartItems(part)[0]).toMatchObject({
      kind: 'tool_use', timestamp: new Date(10).toISOString(),
      nativeTask: { agentId: 'ses_reviewer', status: 'running', model: 'local/worker' },
    });
    const info = { id: 'm', sessionID: 'ses_parent', role: 'user', time: { created: 50 } } as Message;
    expect(openCodePartItems({
      id: 'result', messageID: 'm', sessionID: 'ses_parent', type: 'text', synthetic: true,
      text: '<task id="ses_reviewer" state="completed">\n<task_result>Review complete.</task_result>\n</task>',
    }, info)[0]).toMatchObject({ kind: 'system', notice: { kind: 'agent', title: 'Agent finished' },
      nativeTask: { agentId: 'ses_reviewer', status: 'completed', detail: 'Review complete.' } });
  });
  it('preserves typed v2 forms including numeric and multiselect fields', () => {
    const request = openCodeQuestion({
      id: 'f',
      sessionID: 's',
      questions: [],
      title: 'Configure',
      fields: [
        { key: 'count', type: 'number', required: true },
        {
          key: 'tools',
          type: 'multiselect',
          options: [{ label: 'A, B', value: 'a,b' }],
        },
      ],
    });
    expect(request.requestedSchema).toMatchObject({
      type: 'object',
      required: ['count'],
      properties: {
        count: { type: 'number' },
        tools: { type: 'array', items: { enum: ['a,b'] } },
      },
    });
  });
  it('respects native defaults and translates explicit policies into v2 actions', () => {
    expect(openCodePermissionRules('default')).toBeUndefined();
    expect(
      v2Permissions([
        { permission: 'bash', pattern: 'git *', action: 'ask' },
        { permission: 'task', pattern: '*', action: 'deny' },
      ]),
    ).toEqual([
      { action: 'shell', resource: 'git *', effect: 'ask' },
      { action: 'subagent', resource: '*', effect: 'deny' },
    ]);
    expect(openCodePermissionRules('bypassPermissions')).toEqual([
      { permission: '*', pattern: '*', action: 'allow' },
    ]);
  });
  it('keeps live and persisted v2 assistant block identities consistent', () => {
    const mapped = v2Message('s', {
      id: 'm',
      type: 'assistant',
      agent: 'plan',
      model: { id: 'model', providerID: 'provider' },
      time: { created: 1 },
      content: [
        { type: 'reasoning', text: 'Think' },
        { type: 'text', text: 'Plan' },
      ],
    });
    expect(mapped?.parts.map((part) => part.id)).toEqual(['m:0', 'm:1']);
    expect(
      mapped?.parts
        .flatMap((part) => openCodePartItems(part, mapped.info))
        .map((item) => item.kind),
    ).toEqual(['thinking', 'assistant']);
  });

  it('unwraps OpenCode 2.4 background-result handoffs for their owning child only', () => {
    // Exact persisted shape recorded from OpenCode 2.4.3 (session_message type "synthetic").
    const receipt = (
      text: string,
      childID = 'ses_dcbfbb759ffeNsOvIBWsfI8vDD',
    ) =>
      v2Message('ses_parent', {
        id: 'msg_receipt',
        time: { created: 1 },
        type: 'synthetic',
        metadata: {
          source: 'subagent',
          childID,
          agent: 'General',
          state: 'completed',
        },
        text,
        description: 'Check a small sum',
      })!;
    const envelope = (body: string, id = 'ses_dcbfbb759ffeNsOvIBWsfI8vDD') =>
      `<background-result kind="subagent" sessionID="${id}" state="completed" description="Check a small sum">\n${body}\n</background-result>`;
    const items = (message: ReturnType<typeof receipt>) =>
      openCodePartItems(message.parts[0], message.info);

    expect(items(receipt(envelope('43 — ORCHID')))).toEqual([
      expect.objectContaining({
        kind: 'system',
        content: 'Agent finished\n\n43 — ORCHID',
        notice: { kind: 'agent', title: 'Agent finished', tone: 'success' },
        nativeTask: {
          agentId: 'ses_dcbfbb759ffeNsOvIBWsfI8vDD',
          provider: 'opencode',
          status: 'completed',
          detail: '43 — ORCHID',
        },
      }),
    ]);

    // Child output keeps its own markup, including a literal closing tag of the envelope.
    const markup =
      'Found `</background-result>` in docs.\n<task_result>quoted</task_result>';
    expect(items(receipt(envelope(markup)))[0].nativeTask?.detail).toBe(markup);

    // An envelope naming a different session is not stripped or attributed to it.
    const foreign = envelope('Not mine', 'ses_other');
    expect(items(receipt(foreign))[0].nativeTask).toEqual({
      agentId: 'ses_dcbfbb759ffeNsOvIBWsfI8vDD',
      provider: 'opencode',
      status: 'completed',
      detail: foreign,
    });

    // Literal user and assistant text with the same markup stays verbatim.
    const typed = {
      id: 'typed',
      sessionID: 'ses_parent',
      messageID: 'u',
      type: 'text',
      text: envelope('typed'),
    } satisfies Part;
    expect(
      openCodePartItems(typed, {
        id: 'u',
        sessionID: 'ses_parent',
        role: 'user',
        time: { created: 1 },
      } as Message)[0],
    ).toMatchObject({ kind: 'user', content: envelope('typed') });
    expect(
      openCodePartItems({ ...typed, messageID: 'a' }, {
        id: 'a',
        sessionID: 'ses_parent',
        role: 'assistant',
        time: { created: 1 },
      } as Message)[0],
    ).toMatchObject({ kind: 'assistant', content: envelope('typed') });
  });

  it('recovers a child assignment from the first saved parent call that opened it', () => {
    const call = (
      id: string,
      agentId: string,
      prompt: unknown,
    ): ClaudeTranscriptItem => ({
      id,
      kind: 'tool_use',
      timestamp: new Date(1).toISOString(),
      providerToolInput: { prompt },
      nativeTask: { agentId, provider: 'opencode', status: 'running' },
    });
    const history = [
      call('other', 'ses_other', 'Unrelated'),
      call('open', 'ses_child', 'Add 17 and 26.'),
      {
        ...call('result', 'ses_child', 'Add 17 and 26.'),
        kind: 'tool_result' as const,
      },
      call('follow-up', 'ses_child', 'Now add 1.'),
    ];
    expect(openCodeChildAssignment(history, 'ses_child')).toBe(
      'Add 17 and 26.',
    );
    expect(openCodeChildAssignment(history, 'ses_missing')).toBeUndefined();
    expect(
      openCodeChildAssignment(
        [call('open', 'ses_child', { text: 'not a prompt' })],
        'ses_child',
      ),
    ).toBeUndefined();
  });
  it('drops only the generated child opening that repeats the known assignment', () => {
    const assignment =
      'Calculate 17 + 26 and reply with the result and reference ORCHID. Use no tools.';
    const generated =
      'You are a subagent spawned by another session.\n' + assignment;
    const opening = {
      id: 'open',
      sessionID: 'ses_child',
      role: 'user',
      time: { created: 1 },
    } as Message;
    const row = (
      id: string,
      kind: 'user' | 'assistant',
      content: string,
      message = 'open',
    ): ClaudeTranscriptItem => ({
      id,
      kind,
      content,
      transcriptMessageId: message,
      timestamp: new Date(1).toISOString(),
    });
    const reply = row('reply', 'assistant', '43 — ORCHID', 'answer');
    const followUp = row('follow', 'user', generated, 'later');

    expect(
      withoutChildAssignmentEcho(
        [row('open:text', 'user', generated), reply, followUp],
        opening,
        assignment,
      ),
    ).toEqual([reply, followUp]);
    // Anything other than the exact generated text is user-visible content.
    for (const text of [
      assignment,
      generated + '\nAlso check 18 + 26.',
      'You are a subagent spawned by another session.\nOther work',
    ])
      expect(
        withoutChildAssignmentEcho(
          [row('open:text', 'user', text), reply],
          opening,
          assignment,
        ),
      ).toHaveLength(2);
    expect(
      withoutChildAssignmentEcho(
        [row('open:text', 'user', generated), reply],
        opening,
        undefined,
      ),
    ).toHaveLength(2);
    expect(
      withoutChildAssignmentEcho(
        [row('open:text', 'user', generated), reply],
        { ...opening, role: 'assistant' } as Message,
        assignment,
      ),
    ).toHaveLength(2);
    // An opening message with an attachment keeps every row.
    const image: ClaudeTranscriptItem = {
      ...row('open:image', 'user', ''),
      images: [{ mediaType: 'image/png', data: 'AA==' }],
    };
    expect(
      withoutChildAssignmentEcho(
        [row('open:text', 'user', generated), image, reply],
        opening,
        assignment,
      ),
    ).toHaveLength(3);
  });

  it('normalizes native V2 skills, background handoffs and interrupted steps from saved messages', () => {
    const time = { created: 1 };
    const skill = v2Message('ses_parent', {
      id: 'skill', time, type: 'skill', skill: 'quality-checks', name: 'Quality checks', text: 'Skill instructions',
    })!;
    expect(openCodePartItems(skill.parts[0], skill.info)[0]).toMatchObject({
      kind: 'system', notice: { kind: 'skill' }, content: 'Loaded skill Quality checks',
    });
    const handoff = v2Message('ses_parent', {
      id: 'handoff', time, type: 'synthetic',
      text: '<subagent sessionID="ses_child" state="completed" description="Review">\nChanges checked.\n</subagent>',
    })!;
    expect(openCodePartItems(handoff.parts[0], handoff.info)[0]).toMatchObject({
      kind: 'system', nativeTask: { agentId: 'ses_child', status: 'completed', detail: 'Changes checked.' },
    });
    const aborted = v2Message('ses_parent', { id: 'aborted', time, type: 'assistant', agent: 'build',
      model: { id: 'model', providerID: 'provider' }, content: [], error: { type: 'aborted', message: 'Step interrupted' } })!;
    expect(openCodeMessageOutcome(aborted.info)).toMatchObject({
      id: 'aborted:error', kind: 'system', notice: { kind: 'interruption', tone: 'info' },
    });
  });
});
