import { claudeAgentMessage } from './claude-agent-message.js';

const envelope =
  '<agent-message from="af8cdb1911fc5f307">\n[Subagent hand-back] Tests passed.\n\nDetails preserved.\n</agent-message>';

describe('Claude agent message envelopes', () => {
  it.each([envelope, `Another Claude session sent a message:\n${envelope}`])(
    'extracts a hand-back and child identity for the shared chat',
    (text) => {
      expect(claudeAgentMessage(text)).toMatchObject({
        senderId: 'af8cdb1911fc5f307', messageType: 'result',
        body: 'Tests passed.\n\nDetails preserved.',
      });
    },
  );

  it('accepts ordinary messages, CRLF, and additional envelope attributes', () => {
    expect(
      claudeAgentMessage(
        'Another Claude session sent a message:\r\n<agent-message priority="normal" from=\'reviewer\'>\r\nStill reviewing.\r\n</agent-message>',
      ),
    ).toMatchObject({ sender: 'reviewer', messageType: 'message', body: 'Still reviewing.' });
  });

  it('uses the native peer ID separately from its display name', () => {
    expect(claudeAgentMessage('Summary', {
      kind: 'peer', from: 'worker-path', name: 'Reviewer', senderTaskId: 'worker-id',
    })).toMatchObject({ sender: 'Reviewer', senderId: 'worker-id', messageType: 'message', body: 'Summary' });
    expect(claudeAgentMessage('Summary', {
      kind: 'peer', from: 'worker-path', name: 'Reviewer',
    })).toMatchObject({ sender: 'Reviewer', senderId: 'worker-path' });
  });

  it.each([
    `Explain this:\n${envelope}`,
    `\`\`\`xml\n${envelope}\n\`\`\``,
    `> ${envelope}`,
    `    ${envelope}`,
    `\`${envelope}\``,
    `${envelope}\nPlease review this`,
    '<agent-message from="reviewer">Unfinished',
    '<agent-message>No sender</agent-message>',
    '<agent-message from="">No sender</agent-message>',
    '<agent-message from="reviewer"> </agent-message>',
    '<agent-message notfrom="reviewer">Invalid attribute</agent-message>',
    'Please continue',
  ])('preserves human prompts and invalid envelopes: %s', (text) => {
    expect(claudeAgentMessage(text)).toBeUndefined();
  });
});
