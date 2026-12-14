import {
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { LeadMessage, LeadMessagesInput } from '@elevenex/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import {
  leadMessages,
  orchestratorTurns as turns,
  sessionCompletionNotices as notices,
} from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { latestLeadTurn } from './chat-records.js';
import { MessageStoreService } from './message-store.service.js';
import { fingerprint } from './orchestrator-events.js';

type Turn = typeof turns.$inferSelect;
export type AgentRead = Omit<LeadMessagesInput, 'leadId' | 'view'> & {
  view?: 'main' | 'threads';
};
export type AgentPost = { text: string; rootId?: number; requestId: string };

/** Public history is committed with its native turn receipt. Synthetic prompts,
 * worker reports and tool payloads never become public messages. */
@Injectable()
export class LeadPublications {
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly messages: MessageStoreService,
    private readonly navigation: NavigationEventsService,
  ) {}
  private get db() {
    return this.board.db;
  }

  latest(sessionId: number) {
    return latestLeadTurn(this.db, sessionId);
  }

  private assertPublicRoot(leadId: number, rootId?: number) {
    if (rootId === undefined) return;
    const root = this.messages.get(leadId, rootId);
    if (!root || root.side || root.rootId !== null)
      throw new ForbiddenException('Choose a public thread of this lead.');
  }

  read(sessionId: number, input: AgentRead) {
    const lead = this.board.forSession(sessionId);
    if (
      Reflect.get(input, 'side') === true ||
      (input.view !== undefined &&
        input.view !== 'main' &&
        input.view !== 'threads')
    )
      throw new ForbiddenException('Choose public lead messages.');
    this.assertPublicRoot(lead.id, input.rootId);
    const page = this.messages.page({
      leadId: lead.id,
      view: input.view ?? 'main',
      rootId: input.rootId,
      before: input.before,
      limit: input.limit,
    });
    return { ...page, unreadSide: 0, sideAvailable: false };
  }

  post(sessionId: number, input: AgentPost): LeadMessage {
    const lead = this.board.forSession(sessionId);
    if (Reflect.get(input, 'side') === true)
      throw new ForbiddenException(
        'Only the person can start a side question.',
      );
    this.assertPublicRoot(lead.id, input.rootId);
    const requestId = 'post:' + fingerprint(input.requestId);
    const result = this.db.transaction(
      () => {
        this.board.forSession(sessionId);
        const turn = this.latest(sessionId);
        const prior = this.db
          .select({ id: leadMessages.id })
          .from(leadMessages)
          .where(
            and(
              eq(leadMessages.leadId, lead.id),
              eq(leadMessages.author, 'lead'),
              eq(leadMessages.requestId, requestId),
            ),
          )
          .get();
        if (!prior && (!turn?.delivery || turn.delivery.completed))
          throw new ConflictException('This lead turn is no longer active.');
        const post = this.messages.publish({
          leadId: lead.id,
          requestId,
          text: input.text,
          rootId: input.rootId,
          side: false,
        });
        // Replaying an older receipt must not suppress a different turn's answer.
        if (!prior && turn)
          this.db
            .update(turns)
            .set({
              delivery: { ...turn.delivery, leadId: lead.id, postId: post.id },
            })
            .where(eq(turns.id, turn.id))
            .run();
        return post;
      },
      { behavior: 'immediate' },
    );
    this.navigation.orchestratorPreparationChanged(lead.id);
    return result;
  }

  /** Recheck after the asynchronous transcript read. A late reply cannot
   * complete a replacement session or consume another wake batch. */
  finish(turn: Turn, answer: string | undefined, failure?: string): boolean {
    const finished = this.db.transaction(
      (tx) => {
        const current = this.latest(turn.sessionId);
        const delivery = current?.delivery;
        if (
          !current ||
          current.id !== turn.id ||
          !delivery ||
          delivery.completed
        )
          return false;
        const { leadId, messageId, postId, wakeId, milestone } = delivery;
        const host = this.board.row(leadId);
        if (host.state === 'closed' || host.sessionId !== turn.sessionId)
          return false;
        const source = messageId
          ? tx
              .select({ rootId: leadMessages.rootId, id: leadMessages.id })
              .from(leadMessages)
              .where(
                and(
                  eq(leadMessages.leadId, leadId),
                  eq(leadMessages.id, messageId),
                  eq(leadMessages.side, false),
                  eq(leadMessages.author, 'user'),
                  eq(leadMessages.hostSessionId, turn.sessionId),
                  eq(leadMessages.promptId, current.promptId),
                  inArray(leadMessages.delivery, ['accepted', 'unconfirmed']),
                ),
              )
              .get()
          : undefined;
        if (messageId && !source) return false;
        const { leadUpdate, ...cards } = current.cards;
        const hasCards = Object.keys(cards).length > 0;
        // A routine wake can have an ordinary-looking assistant final. Only an
        // explicit public handoff, plan, goal or decision makes that turn visible.
        const publish = !leadUpdate || milestone || hasCards;
        const text =
          (failure ? milestone : answer?.trim() || milestone)?.slice(
            0,
            64000,
          ) ?? '';
        let resultId = postId;
        if (postId) {
          if (hasCards) this.messages.addCards(leadId, postId, cards);
        } else if (publish && (text || hasCards)) {
          resultId = this.messages.publish({
            leadId,
            requestId: 'turn:' + current.id,
            rootId: source?.rootId ?? undefined,
            text,
            ...(hasCards ? { cards } : {}),
          }).id;
        }
        let resultMessageId: number | undefined;
        if (source) {
          const error =
            failure ||
            (!postId && !text && !hasCards
              ? 'The lead finished without a reply.'
              : undefined);
          this.messages.transition(
            leadId,
            source.id,
            ['dispatching', 'accepted', 'unconfirmed'],
            error ? 'failed' : 'completed',
            { error },
          );
          // Explicit posts can deliberately target another discussion.
          // Only a reply in the source lane gets a reciprocal jump.
          if (!error && resultId && resultId > source.id) {
            const linked = tx
              .update(leadMessages)
              .set({
                hostSessionId: current.sessionId,
                promptId: current.promptId,
              })
              .where(
                and(
                  eq(leadMessages.id, resultId),
                  eq(leadMessages.leadId, leadId),
                  eq(leadMessages.author, 'lead'),
                  eq(leadMessages.side, false),
                  source.rootId === null
                    ? isNull(leadMessages.rootId)
                    : eq(leadMessages.rootId, source.rootId),
                ),
              )
              .run().changes;
            if (linked) resultMessageId = resultId;
          }
        }
        if (wakeId)
          tx.update(notices)
            .set(
              failure
                ? { state: 'unconfirmed' }
                : { state: 'consumed', processedAt: new Date().toISOString() },
            )
            .where(
              and(
                eq(notices.orchestratorId, leadId),
                eq(notices.recipientId, turn.sessionId),
                eq(notices.wakeId, wakeId),
                inArray(notices.state, [
                  'accepted',
                  'dispatching',
                  'unconfirmed',
                ]),
              ),
            )
            .run();
        tx.update(turns)
          .set({
            delivery: {
              ...delivery,
              resultMessageId,
              publicProgress: undefined,
              syncingAt: undefined,
              completed: true,
            },
          })
          .where(eq(turns.id, current.id))
          .run();
        return true;
      },
      { behavior: 'immediate' },
    );
    if (finished && turn.delivery) {
      if (turn.delivery.wakeId)
        this.navigation.orchestratorChanged(turn.delivery.leadId, true);
      else this.navigation.orchestratorPreparationChanged(turn.delivery.leadId);
    }
    return finished;
  }
}
