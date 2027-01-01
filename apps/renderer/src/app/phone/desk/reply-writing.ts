import type { LeadGoal } from '@elevenex/shared';
import { count, id, object, text } from '../../backend/http/workspace-values';

type ReplyField = 'lead' | 'reply' | 'My answer' | 'Ask lead';

/** Separate written answers from option selections, delegations and proof prompts. */
export function replyKey(goal: LeadGoal, field: ReplyField, reference = ''): string {
  return JSON.stringify([goal.project, goal.task, goal.session, goal.branch, goal.started ?? null, field, reference]);
}

export function readReply(data: unknown) {
  const raw = object(data), key = text(raw['key'], 8192);
  const parts: unknown = JSON.parse(key);
  if (!Array.isArray(parts) || parts.length !== 7) throw Error();
  const [project, task, session, branch, started, field, reference] = parts;
  id(project);
  id(task);
  id(session);
  text(branch, 4096);
  if (started !== null) count(started);
  if (!['lead', 'reply', 'My answer', 'Ask lead'].includes(field) ||
      (field === 'lead') !== (text(reference, 256) === '')) throw Error();
  return { id: key, value: [key, text(raw['text'], 16_000)] as const };
}
