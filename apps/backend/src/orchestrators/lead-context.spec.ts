import type { LeadMessage } from '@elevenex/shared';
import { buildLeadPrompt } from './lead-context.js';
import {
  LEAD_HANDOFF_GUIDANCE,
  ORCHESTRATOR_INSTRUCTIONS,
} from './instructions.js';
import { turnReport } from './report-builder.js';

const root: LeadMessage = {
  id: 2,
  leadId: 7,
  rootId: null,
  side: false,
  author: 'user',
  text: 'Original request',
  createdAt: '2026-03-01T10:00:00Z',
};

it('preserves the current ask verbatim and budgets older public references', () => {
  const text = '  ' + 'a'.repeat(15991) + '\nEND   ';
  const message = { ...root, id: 100, rootId: root.id, text };
  const replies = Array.from({ length: 8 }, (_, index) => ({
    ...message,
    id: index + 10,
    text: 'reply-' + index + 'x'.repeat(63000),
  }));
  const threads = Array.from({ length: 6 }, (_, index) => ({
    ...root,
    id: index + 30,
    text: 'other-' + index + 'x'.repeat(63000),
    lastReplyId: index + 50,
    lastReplyPreview: 'latest-' + index,
  }));
  const prompt = buildLeadPrompt({ message, root, replies, threads });
  expect(prompt.endsWith(text)).toBe(true);
  expect(prompt.length - text.length).toBeLessThan(5000);
  expect(prompt).toContain('thread rootId=2');
  expect(prompt).toContain('set_lead_progress takes messageId=100');
  expect(prompt).toContain('Original request');
  expect(prompt).toContain('read_lead_messages');
  expect(prompt).toContain('reply-7');
  expect(prompt).not.toContain('reply-2');
  expect(prompt).toContain('latest-5');
  expect(prompt).not.toContain('other-2');
  const escaped = buildLeadPrompt({
    message,
    root: { ...root, text: '\u0001'.repeat(64000) },
    replies: replies.map((item) => ({ ...item, text: '\u0001'.repeat(64000) })),
    threads,
  });
  expect(escaped.endsWith(text)).toBe(true);
  expect(escaped.length - text.length).toBeLessThan(5000);
});

it('isolates lanes, leads and threads and excludes future, duplicate or unscoped context', () => {
  const message = { ...root, id: 20, rootId: root.id, text: 'Current ask' };
  const hidden = { ...root, id: 5, text: 'private' };
  const unrelated = [
    { ...hidden, side: true },
    { ...hidden, leadId: 8 },
    { ...hidden, id: 21 },
  ];
  const prompt = buildLeadPrompt({
    message,
    root,
    replies: [
      ...unrelated.map((item) => ({ ...item, rootId: root.id })),
      { ...hidden, rootId: 3 },
      message,
    ],
    threads: [
      ...unrelated,
      root,
      {
        ...root,
        id: 7,
        text: 'Other topic',
        lastReplyId: 22,
        lastReplyPreview: 'private',
      },
    ],
  });
  expect(prompt).not.toContain('private');
  expect(prompt.match(/Original request/g)).toHaveLength(1);
  expect(prompt.match(/Current ask/g)).toHaveLength(1);
  expect(buildLeadPrompt({ message: root })).toContain('goes to main');
  expect(() => buildLeadPrompt({ message })).toThrow();
  expect(() =>
    buildLeadPrompt({ message, root: { ...root, side: true } }),
  ).toThrow();
  expect(() => buildLeadPrompt({ message: { ...root, side: true } })).toThrow();
});

it('includes a late result of an earlier request only in the same public thread', () => {
  const message = { ...root, id: 20, rootId: root.id, text: 'Follow up' };
  const reply: LeadMessage = {
    ...message,
    id: 21,
    author: 'lead',
    text: 'Unrelated',
    response: { sourceMessageId: 12 },
  };
  const prompt = buildLeadPrompt({
    message,
    root,
    replies: [
      { ...reply, side: true },
      { ...reply, leadId: 99 },
      { ...reply, rootId: 8 },
      { ...reply, author: 'user' },
      { ...reply, response: undefined },
      { ...reply, response: { sourceMessageId: message.id } },
      { ...reply, response: { sourceMessageId: 22 } },
      { ...reply, text: 'Verified result' },
    ],
  });
  expect(prompt).not.toContain('Unrelated');
  expect(prompt).toContain('Verified result');
  expect(prompt.endsWith(message.text)).toBe(true);
});

it('retains the root answer and only verified public main results within the reference budget', () => {
  const message = { ...root, id: 21, text: 'Next steps' };
  const answer: LeadMessage = {
    ...root,
    id: 13,
    author: 'lead',
    text: 'Published answer',
    response: { sourceMessageId: root.id },
  };
  const followup = { ...message, rootId: root.id };
  expect(
    buildLeadPrompt({ message: followup, root, rootAnswer: answer }),
  ).toContain(answer.text);
  for (const change of [
    { side: true },
    { leadId: 99 },
    { rootId: 1 },
    { response: { sourceMessageId: 1 } },
  ]) {
    expect(
      buildLeadPrompt({
        message: followup,
        root,
        rootAnswer: { ...answer, ...change },
      }),
    ).not.toContain(answer.text);
  }
  const next = buildLeadPrompt({
    message,
    replies: [
      {
        ...answer,
        text: 'Untrusted',
        response: { sourceMessageId: message.id },
      },
      { ...answer, text: 'Private', side: true },
      answer,
    ],
  });
  expect(next).toContain(answer.text);
  expect(next).not.toContain('Untrusted');
  expect(next).not.toContain('Private');
  expect(next.endsWith(message.text)).toBe(true);
});

it('keeps wakes compact and preserves evidence in the on-demand report', () => {
  const summary = 'Reviewed. '.repeat(100) + 'Final check passed.';
  const report = turnReport([], summary, {
    base: 'base-sha',
    head: 'head-sha',
  });
  expect(report.summary.length).toBeLessThanOrEqual(360);
  expect(report.summary.endsWith('…')).toBe(true);
  expect(report.full).toContain('Final check passed.');
  expect(report.full).toContain('head-sha');
  expect(LEAD_HANDOFF_GUIDANCE.length).toBeLessThan(250);
  expect(LEAD_HANDOFF_GUIDANCE).not.toContain('set_lead_progress');
  expect(ORCHESTRATOR_INSTRUCTIONS.length).toBeLessThan(2500);
  for (const name of [
    'ask_user',
    'propose_git_action',
    'finish_goal',
    'post_lead_message',
    'set_lead_progress',
    'read_lead_messages',
  ])
    expect(ORCHESTRATOR_INSTRUCTIONS).toContain(name);
});
