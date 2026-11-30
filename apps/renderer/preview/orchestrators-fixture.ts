import type { BackendResult, OrchestratorAnswer, OrchestratorCreate, OrchestratorListQuery, OrchestratorQuestion, OrchestratorSummary, OrchestratorWork, OrchestratorWorkQuery } from '@elevenex/shared';

const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
export class OrchestratorsFixture {
  private roots: OrchestratorSummary[] = [
    { sessionId: 401, workspaceId: 41, name: 'Checkout reliability', repoId: 1, repoName: 'payments-api', projectId: 1, status: 'attention', pendingQuestions: 1 },
    { sessionId: 400, workspaceId: 41, name: 'Settlement reconciliation', repoId: 1, repoName: 'payments-api', projectId: 1, status: 'running', pendingQuestions: 0 },
  ];
  private readonly questions = new Map<number, OrchestratorQuestion[]>([[401, [{
    id: 8, question: 'How should we roll out the new retry policy?', recommendation: 'Start with 5% of orders and compare duplicate charges before expanding.',
    options: ['Start with 5%', 'Roll out to all orders'], answer: null, delivery: null,
    artefact: { taskId: 11, id: 'retry-notes', revision: 13 },
  }]]]);
  list(query: OrchestratorListQuery) {
    return ok({ items: this.roots.filter(row => (!query.projectId || query.projectId === row.projectId) && (!query.sessionId || row.sessionId === query.sessionId) && (!query.needsYou || row.pendingQuestions)), next: null });
  }
  create(input: OrchestratorCreate) {
    const row = { workspaceId: 40 + input.repoId, sessionId: (this.roots[0]?.sessionId ?? 400) + 1, name: input.name, repoId: input.repoId, projectId: input.repoId,
      repoName: input.repoId === 1 ? 'payments-api' : 'storefront', status: 'queued', pendingQuestions: 0 };
    this.roots = [row, ...this.roots];
    return ok(row);
  }
  work(query: OrchestratorWorkQuery): BackendResult<OrchestratorWork> {
    return ok({ sessionId: query.sessionId, pendingQuestions: (this.questions.get(query.sessionId) ?? []).filter(q => !q.answer).length, tasks: { items: query.sessionId === 401 ? [{ id: 11, name: 'Make retries safe', state: 'ready', sessionId: 101, parentTaskId: null }] : [], next: null },
      questions: { items: (this.questions.get(query.sessionId) ?? []).filter(q => !!q.answer === !!query.answered), next: null } });
  }
  answer(input: OrchestratorAnswer) {
    this.questions.set(input.sessionId, (this.questions.get(input.sessionId) ?? []).map(q => q.id === input.questionId ? { ...q, answer: input.answer, delivery: 'accepted' } : q));
    this.roots = this.roots.map(row => row.sessionId === input.sessionId ? { ...row, pendingQuestions: 0, status: 'running' } : row);
    return ok({ accepted: true as const });
  }
}
