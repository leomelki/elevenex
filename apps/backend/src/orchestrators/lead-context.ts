import type { LeadMessage } from '@elevenex/shared';

type LeadContext = {
  message: LeadMessage;
  root?: LeadMessage;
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
    const recent = replies
      .slice(-8)
      .filter(
        (item) =>
          publicHere(item) &&
          item.rootId === root.id &&
          item.id > root.id &&
          item.id < message.id,
      )
      .slice(-5);
    context.push(
      'Thread history ' +
        JSON.stringify({
          root: excerpt(root, 1200),
          replies: recent.map((item) => excerpt(item, 420)),
        }),
    );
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
  );
  context.push(message.text);
  return context.join('\n\n');
}
