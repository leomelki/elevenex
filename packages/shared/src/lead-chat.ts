import type { SessionChatRecord } from './session-chat';
import {
  bool,
  choice,
  integer,
  list,
  optional,
  record,
  string,
} from './lead-contract-values';
const id = integer(1);
export const readLeadChatCards = record({
  leadContinuation: optional(record({ fromSessionId: id, note: optional(string(4000)) })),
  leadHandoff: optional(record({ taskId: id, ownershipVersion: integer(0), taskTitle: string(200, 1),
    tool: choice('changes', 'browser'), title: string(200, 1) })),
  leadDecisionIds: optional(list(id, 10)),
  leadUpdate: optional(
    record({
      notable: bool,
      events: list(
        record({
          id,
          kind: string(64, 1),
          entryKey: optional(string(80)),
          taskId: optional(id),
          sessionId: optional(id),
          title: optional(string(200)),
          summary: string(1500),
          at: string(64),
        }),
        20,
      ),
      actions: optional(
        list(
          choice(
            'answered',
            'started',
            'messaged',
            'stopped',
            'merged',
            'wrote_brief',
          ),
          6,
        ),
      ),
    }),
  ),
  leadPlan: optional(
    record({
      proposed: bool,
      decisionId: optional(id),
      entries: list(
        record({
          entryKey: string(80, 1),
          title: string(200, 1),
          brief: optional(string(300)),
          after: optional(list(string(80), 40)),
          taskId: optional(id),
          origin: optional(choice('planned', 'adopted')),
        }),
        40,
      ),
    }),
  ),
  leadGoal: optional(
    record({
      state: choice('done', 'ready_for_review'),
      tasks: integer(0, 40),
      merged: integer(0, 40),
      decisions: integer(0),
      durationSec: integer(0),
    }),
  ),
}) satisfies (
  raw: unknown,
) => Pick<SessionChatRecord, 'leadUpdate' | 'leadPlan' | 'leadGoal'>;
