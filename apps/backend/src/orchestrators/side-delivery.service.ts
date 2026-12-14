import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { MessageStoreService } from './message-store.service.js';
import { SideQuestionService } from './side-question.service.js';

/** Independent of the native host, its wake scheduler, and its permissions. */
@Injectable()
export class SideDelivery implements OnModuleDestroy {
  private readonly running = new Map<number, AbortController>();
  private readonly log = new Logger(SideDelivery.name);
  private stopped = false;

  constructor(
    private readonly board: OrchestratorBoard,
    private readonly messages: MessageStoreService,
    private readonly generation: SideQuestionService,
    private readonly navigation: NavigationEventsService,
  ) {}

  available(leadId: number) {
    return this.generation.available(leadId);
  }
  onModuleDestroy() {
    this.stopped = true;
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
  }
  cancel(leadId: number) {
    this.running.get(leadId)?.abort();
  }
  recover(leadId: number) {
    if (this.running.has(leadId)) return;
    for (const message of this.messages.pending(leadId, true)) {
      this.messages.transition(
        leadId,
        message.id,
        ['dispatching', 'accepted'],
        'failed',
        {
          error:
            'The side answer was interrupted. Ask again to start a new answer.',
        },
      );
    }
    this.start(leadId);
  }
  start(leadId: number) {
    if (
      this.stopped ||
      this.running.has(leadId) ||
      !this.messages.next(leadId, true)
    )
      return;
    const controller = new AbortController();
    this.running.set(leadId, controller);
    void this.drain(leadId, controller.signal)
      .catch((e) => this.log.error(e))
      .finally(() => {
        this.running.delete(leadId);
        if (
          !this.stopped &&
          !controller.signal.aborted &&
          this.board.row(leadId).state === 'active'
        )
          this.start(leadId);
      });
  }
  private async drain(leadId: number, signal: AbortSignal) {
    while (!signal.aborted && this.board.row(leadId).state === 'active') {
      const message = this.messages.next(leadId, true);
      if (
        !message ||
        !this.messages.transition(leadId, message.id, ['queued'], 'dispatching')
      )
        return;
      this.navigation.orchestratorPreparationChanged(leadId);
      try {
        const answer = await this.generation.answer(leadId, message, signal);
        if (signal.aborted || this.board.row(leadId).state === 'closed') return;
        this.board.db.transaction(() => {
          if (
            !this.messages.transition(
              leadId,
              message.id,
              ['dispatching'],
              'completed',
            )
          )
            return;
          this.messages.publish({
            leadId,
            requestId: 'side:' + message.id,
            side: true,
            rootId: message.rootId ?? message.id,
            text: answer.trim().slice(0, 64000),
          });
        });
      } catch {
        if (signal.aborted) return;
        this.messages.transition(
          leadId,
          message.id,
          ['dispatching'],
          'failed',
          {
            error:
              'Could not answer this side question. Ask again to try another answer.',
          },
        );
      }
      this.navigation.orchestratorPreparationChanged(leadId);
    }
  }
}
