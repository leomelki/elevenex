import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, isNotNull, lt, or } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { ORCHESTRATOR_PAGE_SIZE, type OrchestratorQuestion } from '@elevenex/shared';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import { orchestratorQuestions as questions, sessions, taskArtefacts as artefacts, workspaces } from '../database/schema/index.js';
import { desktopChatDeliveryKey } from '../desktop-workspace/desktop-chat-delivery.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { TaskArtefactsService } from '../task-artefacts/task-artefacts.service.js';

export interface QuestionDraft {
  requestId: string;
  question: string;
  options: string[];
  recommendation?: string;
  brief?: string;
  artefact?: OrchestratorQuestion['artefact'];
  source?: { sessionId: number; requestId?: string };
}

@Injectable()
export class OrchestratorQuestionsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly publications: TaskArtefactsService,
    private readonly runtimeSessions: SessionsService,
    private readonly navigation: NavigationEventsService,
  ) {}

  async post(sessionId: number, draft: QuestionDraft, signal: AbortSignal) {
    const session = await this.runtimeSessions.findOne(sessionId);
    if (session.surface !== 'orchestrator' || !session.workspaceId || session.status === 'archived')
      throw new ConflictException('Only an active repository orchestrator can post a user decision.');
    if (!!draft.brief === !!draft.artefact) throw new BadRequestException('Supply a short brief or one published artefact revision.');
    const fingerprint = createHash('sha256').update(JSON.stringify([
      draft.question, draft.options, draft.recommendation, draft.brief, draft.artefact?.taskId, draft.artefact?.id, draft.artefact?.revision,
      draft.source?.sessionId, draft.source?.requestId,
    ])).digest('hex');
    const key = and(eq(questions.sessionId, sessionId), eq(questions.requestId, draft.requestId));
    const prior = this.db.select().from(questions).where(key).get();
    const receipt = (row: typeof questions.$inferSelect) => {
      if (row.fingerprint !== fingerprint) throw new ConflictException('That question requestId was already used with different details.');
      const artefact = this.db.select({ taskId: artefacts.taskId, id: artefacts.id, revision: artefacts.revision })
        .from(artefacts).where(eq(artefacts.revision, row.artefactRevision)).get()!;
      return { questionId: row.id, artefact, status: row.answer === null ? 'pending' : 'answered', answer: row.answer };
    };
    if (prior) return receipt(prior);
    signal.throwIfAborted();
    const reference = draft.artefact ?? await this.publications.publish(session.workspaceId, sessionId, {
      id: 'decision-' + sessionId + '-' + createHash('sha256').update(draft.requestId).digest('hex').slice(0, 20),
      title: draft.question.slice(0, 120), folder: ['Decisions'], format: 'markdown', parts: [], entry: false, content: draft.brief,
    }, signal);
    signal.throwIfAborted();
    const result = this.db.transaction(tx => {
      const current = tx.select().from(sessions).where(eq(sessions.id, sessionId)).get();
      if (!current || current.status === 'archived' || current.workspaceId !== session.workspaceId)
        throw new ConflictException('This orchestrator is no longer available.');
      const worker = draft.source && tx.select({ sessionId: sessions.id, name: sessions.name, taskId: workspaces.id }).from(sessions)
        .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId)).where(and(eq(sessions.id, draft.source.sessionId),
          eq(workspaces.taskCreatedBySessionId, sessionId), eq(workspaces.repoId, session.repoId), eq(sessions.surface, 'session'))).get();
      if (draft.source && !worker) throw new BadRequestException('The source worker must belong to a task owned by this orchestrator.');
      const source = tx.select({ revision: artefacts.revision }).from(artefacts)
        .innerJoin(workspaces, eq(workspaces.id, artefacts.taskId)).where(and(
          eq(artefacts.id, reference.id), eq(artefacts.revision, reference.revision), eq(artefacts.taskId, reference.taskId),
          eq(workspaces.repoId, session.repoId),
          or(and(eq(workspaces.isDefault, true), eq(artefacts.sessionId, sessionId)), eq(workspaces.taskCreatedBySessionId, sessionId)),
        )).get();
      if (!source) throw new BadRequestException('Choose a published revision from this orchestrator or one of its tasks.');
      const row = tx.insert(questions).values({
        sessionId, requestId: draft.requestId, fingerprint, question: draft.question, options: draft.options,
        recommendation: draft.recommendation ?? null, artefactRevision: source.revision, createdAt: new Date().toISOString(),
        source: worker ? { ...worker, name: worker.name ?? 'Worker', requestId: draft.source?.requestId } : null,
      }).onConflictDoNothing().returning().get() ?? tx.select().from(questions).where(key).get()!;
      return receipt(row);
    }, { behavior: 'immediate' });
    this.navigation.orchestratorInboxChanged();
    return result;
  }

  page(sessionId: number, answered: boolean, after?: number) {
    const rows = this.db.select({ row: questions, artefact: { taskId: artefacts.taskId, id: artefacts.id, revision: artefacts.revision } })
      .from(questions).innerJoin(artefacts, eq(artefacts.revision, questions.artefactRevision))
      .where(and(eq(questions.sessionId, sessionId), answered ? isNotNull(questions.answer) : isNull(questions.answer),
        after === undefined ? undefined : lt(questions.id, after)))
      .orderBy(desc(questions.id)).limit(ORCHESTRATOR_PAGE_SIZE + 1).all();
    const items: OrchestratorQuestion[] = rows.slice(0, ORCHESTRATOR_PAGE_SIZE).map(({ row, artefact }) => ({
      id: row.id, question: row.question, options: row.options, recommendation: row.recommendation, artefact,
      answer: row.answer, delivery: this.delivery(sessionId, row.deliveryId), ...(row.source ? { source: row.source } : {}),
    }));
    return { items, next: rows.length > items.length ? items.at(-1)!.id : null };
  }

  private delivery(sessionId: number, deliveryId: string | null): OrchestratorQuestion['delivery'] {
    if (!deliveryId) return null;
    const state = this.runtimeSessions.delegationHandoffs.prompts.find(desktopChatDeliveryKey(sessionId, deliveryId))?.delivery;
    return state === 'accepted' || state === 'failed' || state === 'unconfirmed' ? state : 'pending';
  }

  /** Claim the human's choice before dispatch. A concurrent desktop can only recover the same choice. */
  reserveAnswer(sessionId: number, questionId: number, answer: string) {
    const result = this.db.transaction(tx => {
      const key = and(eq(questions.id, questionId), eq(questions.sessionId, sessionId));
      const row = tx.select().from(questions).where(key).get();
      if (!row) throw new NotFoundException('Question not found in this orchestrator.');
      if (row.answer !== null && row.answer !== answer) throw new ConflictException('This question already has a different answer.');
      const state = this.delivery(sessionId, row.deliveryId);
      const deliveryId = row.deliveryId && state !== 'failed' ? row.deliveryId : randomUUID();
      if (deliveryId !== row.deliveryId) tx.update(questions).set({ answer, deliveryId }).where(key).run();
      const artefact = tx.select({ taskId: artefacts.taskId, id: artefacts.id, revision: artefacts.revision }).from(artefacts)
        .where(eq(artefacts.revision, row.artefactRevision)).get()!;
      return { deliveryId, question: row.question, source: row.source, artefact, accepted: state === 'accepted' };
    }, { behavior: 'immediate' });
    this.navigation.orchestratorInboxChanged();
    return result;
  }
}
