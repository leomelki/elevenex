import { ForbiddenException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  leadMessages,
  leadParallelRequests as requests,
} from '../database/schema/index.js';
import type { OrchestratorBoard } from './board.service.js';
import { coordinatorFor } from './parallel-identity.js';
import { validWorker } from './parallel-work.js';

export function acceptedRequest(
  board: OrchestratorBoard,
  sessionId: number | null,
) {
  const owner = sessionId && coordinatorFor(board.db, sessionId);
  if (!sessionId || !owner)
    throw new ForbiddenException('This request is no longer active.');
  // Catalog discovery precedes submission. Executing a tool additionally
  // requires the provider's receipt on both the request and its public source.
  const route = board.db
    .select({ request: requests })
    .from(requests)
    .innerJoin(leadMessages, eq(leadMessages.id, requests.messageId))
    .where(
      and(
        eq(requests.messageId, owner.messageId),
        eq(requests.sessionId, sessionId),
        eq(requests.state, 'working'),
        eq(leadMessages.delivery, 'accepted'),
        eq(leadMessages.hostSessionId, sessionId),
        eq(leadMessages.promptId, requests.promptId),
      ),
    )
    .get()?.request;
  if (
    !route?.promptId ||
    route.promptId.startsWith('claim:') ||
    !validWorker(board, route)
  )
    throw new ForbiddenException(
      'This request has no current accepted prompt.',
    );

  return { owner, route };
}
