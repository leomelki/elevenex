import type { LeadMessage } from '@elevenex/shared';

type LeadContext = {
  message: LeadMessage;
  root?: LeadMessage;
  rootAnswer?: LeadMessage;
  replies?: readonly LeadMessage[];
  threads?: readonly LeadMessage[];
};

function excerpt(message: LeadMessage, limit: number) {
  const text =
    message.text ||
    message.cards?.leadPlan?.entries.map((entry) => entry.title).join(', ') ||
    message.cards?.leadHandoff?.title ||
    '[card]';
  return {
    id: message.id,
    author: message.author,
    text: preview(text, limit),
    ...(message.cards?.leadDecisionIds && {
      decisionIds: message.cards.leadDecisionIds,
    }),
  };
}

// Quoting newlines and control characters can expand a short excerpt sixfold.
// Measure encoded text too so history cannot crowd out the current question.
function preview(text: string, limit: number): string {
  let end = Math.min(text.length, limit);
  while (JSON.stringify(text.slice(0, end)).length > limit + 2)
    end = Math.floor(end * 0.75);
  return text.length > end ? text.slice(0, end) + '…' : text;
}

/** History is quoted reference material. Keep the person's full request last,
 * outside every history budget, even for a long message or a busy thread. */
export function buildLeadPrompt({
  message,
  root,
  rootAnswer,
  replies = [],
  threads = [],
}: LeadContext): string {
  const publicHere = (item: LeadMessage) =>
    item.leadId === message.leadId && !item.side;
  if (
    message.side ||
    message.author !== 'user' ||
    message.rootId !== (root?.id ?? null) ||
    (root &&
      (!publicHere(root) || root.rootId !== null || root.id >= message.id))
  )
    throw new Error('Invalid public Lead message context.');

  const context: string[] = [];
  if (root) {
    const answer =
      rootAnswer &&
      publicHere(rootAnswer) &&
      root.author === 'user' &&
      rootAnswer.author === 'lead' &&
      rootAnswer.rootId === null &&
      rootAnswer.id > root.id &&
      rootAnswer.response?.sourceMessageId === root.id
        ? excerpt(rootAnswer, 420)
        : undefined;
    const recent = replies
      .slice(-8)
      .filter(
        (item) =>
          publicHere(item) &&
          item.rootId === root.id &&
          item.id > root.id &&
          (item.id < message.id ||
            (item.id > message.id &&
              item.author === 'lead' &&
              item.response !== undefined &&
              item.response.sourceMessageId > root.id &&
              item.response.sourceMessageId < message.id)),
      )
      .slice(answer ? -4 : -5);
    context.push(
      'Thread history ' +
        JSON.stringify({
          root: excerpt(root, 1200),
          ...(answer && { answer }),
          replies: recent.map((item) => excerpt(item, 420)),
        }),
    );
  } else {
    const outcomes = replies.slice(-3).flatMap((item) =>
      publicHere(item) &&
      item.rootId === null &&
      item.author === 'lead' &&
      item.response &&
      item.response.sourceMessageId < message.id &&
      item.response.sourceMessageId < item.id
        ? [
            {
              sourceMessageId: item.response.sourceMessageId,
              ...excerpt(item, 420),
            },
          ]
        : [],
    );
    if (outcomes.length)
      context.push('Recent public main results ' + JSON.stringify(outcomes));
  }
  const other = threads
    .slice(-6)
    .filter(
      (item) =>
        publicHere(item) &&
        item.rootId === null &&
        item.id !== root?.id &&
        item.id < message.id,
    )
    .slice(-3)
    .map((item) => ({
      ...excerpt(item, 100),
      ...(item.lastReplyId &&
        item.lastReplyId < message.id && {
          latest: item.lastReplyPreview && preview(item.lastReplyPreview, 100),
        }),
    }));
  if (other.length)
    context.push('Other threads by root ' + JSON.stringify(other));
  if (context.length)
    context.unshift(
      'Reference excerpts only. Use read_lead_messages for detail.',
    );
  const destination = root ? 'thread rootId=' + root.id : 'main';
  context.push(
    `Current user message #${message.id}. Your final reply goes to ${destination}.`,
    `For a public checkpoint on this request, set_lead_progress takes messageId=${message.id}.`,
  );
  context.push(message.text);
  return context.join('\n\n');
}
