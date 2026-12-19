import { codexAgentMessage } from './codex-agent-message.js';

describe('incoming Codex agent messages', () => {
  const header =
    'Message Type: MESSAGE\nTask name: /root\nSender: /root/item_artwork\nPayload:\n';
  it('keeps routing metadata when WebMC-style saved bodies are encrypted', () => {
    const message = codexAgentMessage({
      author: '/root/item_artwork',
      recipient: '/root',
      content: [
        { type: 'input_text', text: header },
        { type: 'encrypted_content', encrypted_content: 'secret ciphertext' },
      ],
    });
    expect(message).toMatchObject({
      kind: 'system',
      agentMessage: {
        sender: '/root/item_artwork',
        recipient: '/root',
        messageType: 'message',
        bodyUnavailable: true,
      },
    });
    expect(message?.content).not.toContain('Payload');
    expect(message?.content).not.toContain('secret ciphertext');
    expect(message?.notice?.inbound).toEqual({ name: 'item_artwork', delivery: 'message', withheld: true });
  });
  it.each(['Payload:', 'Payload'])(
    'separates a final result body from routing with %s',
    (label) => {
      const message = codexAgentMessage({
        content:
          header.replace('MESSAGE', 'FINAL_ANSWER').replace('Payload:', label) +
          '\n**Checked** the atlas.\n\n- Tests passed.',
      });
      expect(message?.agentMessage).toEqual({
        sender: '/root/item_artwork',
        recipient: '/root',
        messageType: 'result',
        body: '**Checked** the atlas.\n\n- Tests passed.',
        bodyUnavailable: false,
      });
    },
  );
  it('recognizes child assignments even when the saved prompt body is encrypted', () => {
    const assigned = codexAgentMessage({ author: '/root', content: [
      { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/check\nSender: /root\nPayload:\n' },
      { type: 'encrypted_content', encrypted_content: 'hidden' },
    ] });
    expect(assigned?.notice?.title).toBe('Received an assignment from the parent agent');
    expect(assigned?.agentMessage).toMatchObject({ recipient: '/root/check', bodyUnavailable: true });
    expect(assigned?.notice?.inbound).toEqual({ name: 'Parent agent', delivery: 'assignment', withheld: true });
    expect(assigned?.content).not.toContain('Payload:');
  });
  it('displays the spaced completion envelope with a human-readable sender', () => {
    const result = codexAgentMessage({
      type: 'agent_message',
      content: [
        { type: 'input_text', text: 'Message Type: FINAL ANSWER\r\n\r\nTask name: /root\r\nSender: /root/hello one\r\nPayload: Hello!' },
        { type: 'encrypted_content', text: 'hidden' },
      ],
    });
    expect(result).toMatchObject({
      content: 'Received a final response from hello one\n\nHello!',
      agentMessage: { sender: '/root/hello one', recipient: '/root', messageType: 'result', body: 'Hello!' },
      notice: { kind: 'agent', inbound: { name: 'hello one', delivery: 'completed' } },
    });
  });
  it('strips provider recovery instructions from a failure handback', () => {
    const text = header.replace('MESSAGE', 'FINAL_ANSWER');
    expect(codexAgentMessage({
      text: text + 'Agent errored: Timed out\n\nThis agent\'s turn failed. Retry if necessary.',
    })).toMatchObject({
      content: 'item_artwork failed\n\nTimed out',
      notice: { tone: 'danger', inbound: { name: 'item_artwork', delivery: 'failed' } },
      agentMessage: { messageType: 'result', resultStatus: 'error', body: 'Timed out' },
    });
    expect(codexAgentMessage({ text: text + 'Agent errored: See the notes.' })?.agentMessage?.resultStatus).toBeUndefined();
  });
  it('reads legacy typed subagent notifications without forwarding their JSON', () => {
    const result = codexAgentMessage({
      type: 'agent_message',
      content: '<subagent_notification>\n{"agent_path":"/root/check","status":{"completed":"Reviewed."}}\n</subagent_notification>',
    });
    expect(result).toMatchObject({
      content: 'Received a final response from check\n\nReviewed.',
      agentMessage: { sender: '/root/check', messageType: 'result', body: 'Reviewed.' },
    });
  });
  it('keeps ordinary authored messages and does not invent authors', () => {
    expect(
      codexAgentMessage({ author: '/root/reviewer', text: 'Review ready.' })
        ?.agentMessage?.body,
    ).toBe('Review ready.');
    expect(codexAgentMessage({ text: 'Normal assistant output.' })).toBeNull();
  });
});
