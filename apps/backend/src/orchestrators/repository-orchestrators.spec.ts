import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import type { AgentPromptOptions } from '../agent-runtime/agent-runtime.types.js';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import { ConversationExportService } from '../agent-runtime/conversation-export.service.js';
import { DesktopChatService } from '../desktop-workspace/desktop-chat.service.js';
import { DesktopWorkspaceActivityService } from '../desktop-workspace/desktop-workspace-activity.service.js';
import { DesktopOrchestratorsController } from '../desktop-workspace/desktop-orchestrators.controller.js';
import { tmpdir } from 'node:os';
import { eq } from 'drizzle-orm';
import { DRIZZLE } from '../database/database.provider.js';
import { createTestDb } from '../database/testing/create-test-db.js';
import * as schema from '../database/schema/index.js';
import { ProjectsService } from '../projects/projects.service.js';
import { ReposService } from '../repos/repos.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';
import { WorktreesService } from '../worktrees/worktrees.service.js';
import { WorktreePoolService } from '../worktrees/worktree-pool.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { PtyManager } from '../terminal/pty-manager.service.js';
import { TmuxManager } from '../terminal/tmux-manager.service.js';
import { AGENT_RUNTIME_CLEANUP_SERVICE } from '../agent-runtime/agent-runtime.tokens.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { TaskArtefactsService } from '../task-artefacts/task-artefacts.service.js';
import { trackDesktopChatDelivery } from '../desktop-workspace/desktop-chat-delivery.js';
import { OrchestratorQuestionsService } from './orchestrator-questions.service.js';
import { RepositoryOrchestratorsService } from './repository-orchestrators.service.js';

async function setup() {
  const { db, sqlite } = createTestDb();
  const project = db.insert(schema.projects).values({ name: 'Checkout' }).returning().get();
  const repo = db.insert(schema.repos).values({ name: 'Shop', path: tmpdir(), projectId: project.id }).returning().get();
  const submitPrompt = jest.fn(async (_id: number, _text: string, _title: unknown, _images: unknown, options: AgentPromptOptions) => {
    options.beforeDispatch?.(); options.onAccepted?.('queued');
  });
  const provider = { info: { id: 'opencode', capabilities: {} }, submitPrompt, getRuntimeState: async () => ({}) };
  const module = await Test.createTestingModule({ controllers: [DesktopOrchestratorsController], providers: [
    DesktopChatService, { provide: AgentRuntimeRegistryService, useValue: { getProvider: () => provider } },
    { provide: DesktopWorkspaceActivityService, useValue: { attentionIds: () => [], turnStatus: () => 'queued' } },
    { provide: ConversationExportService, useValue: {} },
    RepositoryOrchestratorsService, OrchestratorQuestionsService, TaskArtefactsService, NavigationEventsService,
    WorkspacesService, SessionsService, ProjectsService, ReposService, { provide: DRIZZLE, useValue: db },
    ...[PtyManager, TmuxManager, WorktreesService, WorktreePoolService, AGENT_RUNTIME_CLEANUP_SERVICE].map(provide => ({ provide, useValue: {} })),
    { provide: SettingsService, useValue: { findOne: async () => ({ defaultAgentProvider: 'opencode' }), getInitialAgentProvider: (id: string) => id, rememberAgentConfig: async () => undefined } },
  ] }).compile();
  return { db, repo, project, module, submitPrompt, roots: module.get(RepositoryOrchestratorsService), questions: module.get(OrchestratorQuestionsService),
    artefacts: module.get(TaskArtefactsService), sessions: module.get(SessionsService), close: async () => { await module.close(); sqlite.close(); } };
}

it('accepts a pinned decision answer only through the desktop and queues it once to its original conversation', async () => {
  const f = await setup(), app = f.module.createNestApplication();
  const previous = process.env.ELEVENEX_CODE_ACCESS;
  const token = 'd'.repeat(64);
  process.env.ELEVENEX_CODE_ACCESS = token;
  try {
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/desktop-workspace/orchestrators';
    const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-elevenex-code-access': token }, body: JSON.stringify(body) });
    expect((await fetch(base)).status).toBe(403);
    const created = await post(base, { name: 'Checkout', repoId: f.repo.id, requestId: randomUUID() });
    expect(created.status).toBe(201);
    const root = await created.json() as { sessionId: number };
    const q = await f.questions.post(root.sessionId, { requestId: 'rollout', question: 'Where to start?',
      options: ['Canary'], brief: 'Start in the test region.' }, new AbortController().signal);
    const path = base + '/' + root.sessionId + '/questions/' + q.questionId + '/answer';
    expect((await post(path, { answer: 'Canary' })).status).toBe(201);
    expect((await post(path, { answer: 'Canary' })).status).toBe(201);
    expect((await post(path, { answer: 'Everywhere' })).status).toBe(409);
    expect(f.submitPrompt).toHaveBeenCalledTimes(1);
    expect(f.submitPrompt.mock.calls[0][0]).toBe(root.sessionId);
    expect(f.submitPrompt.mock.calls[0][1]).toContain(q.artefact.id);
    expect(f.roots.work({ sessionId: root.sessionId, answered: true }).questions.items[0].delivery).toBe('accepted');
  } finally {
    if (previous === undefined) delete process.env.ELEVENEX_CODE_ACCESS;
    else process.env.ELEVENEX_CODE_ACCESS = previous;
    await app.close(); await f.close();
  }
});

it('creates independent orchestrators on one current checkout with idempotent starts and the configured harness', async () => {
  const f = await setup();
  try {
    const input = { repoId: f.repo.id, name: 'Retry policy', requestId: randomUUID() };
    const [first, retry] = await Promise.all([f.roots.create(input), f.roots.create(input)]);
    const second = await f.roots.create({ ...input, requestId: randomUUID(), name: 'Billing' });
    expect(retry.session.id).toBe(first.session.id);
    expect(second.session.id).not.toBe(first.session.id);
    expect(second.workspaceId).toBe(first.workspaceId);
    expect(first.session).toMatchObject({ worktreePath: f.repo.path, surface: 'orchestrator', activeAgentProvider: 'opencode' });
    expect(f.db.select().from(schema.workspaces).all()).toMatchObject([{ isDefault: true }]);
    expect(f.roots.list({ projectId: f.project.id }, () => 'queued', []).items.map(r => r.name)).toEqual(['Billing', 'Retry policy']);
    await expect(f.roots.create({ ...input, name: 'different' })).rejects.toThrow();
  } finally { await f.close(); }
});

it('pins the exact decision brief, isolates peers, and retains one human answer and delivery identity across retries', async () => {
  const f = await setup();
  try {
    const create = (name: string) => f.roots.create({ name, repoId: f.repo.id, requestId: randomUUID() });
    const owner = await create('Retries'), peer = await create('Refunds'), sessionId = owner.session.id;
    const draft = { requestId: 'staged-rollout', question: 'Which rollout?', options: ['Canary', 'Immediate'], brief: 'A canary limits exposure to 5% of orders.' };
    const signal = new AbortController().signal;
    const [first, retry] = await Promise.all([f.questions.post(sessionId, draft, signal), f.questions.post(sessionId, draft, signal)]);
    expect(first).toEqual(retry);
    expect(f.artefacts.read(first.artefact).content).toBe(draft.brief);
    await expect(f.questions.post(sessionId, { ...draft, question: 'Something else?' }, signal)).rejects.toThrow();
    await expect(f.questions.post(peer.session.id, { ...draft, brief: undefined, artefact: first.artefact }, signal)).rejects.toThrow();
    expect(f.roots.list({ projectId: null, needsYou: true }, () => 'done', []).items).toMatchObject([{ sessionId, pendingQuestions: 1 }]);
    expect(f.roots.work({ sessionId }).questions.items[0].artefact).toEqual(first.artefact);
    expect(() => f.questions.reserveAnswer(peer.session.id, first.questionId, 'Canary')).toThrow();
    const claim = f.questions.reserveAnswer(sessionId, first.questionId, 'Canary');
    expect(f.questions.reserveAnswer(sessionId, first.questionId, 'Canary')).toEqual(claim);
    expect(() => f.questions.reserveAnswer(sessionId, first.questionId, 'Immediate')).toThrow();
    await trackDesktopChatDelivery(f.sessions.delegationHandoffs.prompts, sessionId, claim.deliveryId, ['Canary'], async (dispatch, accepted) => {
      dispatch?.(); accepted?.('queued');
    });
    expect(f.questions.reserveAnswer(sessionId, first.questionId, 'Canary')).toMatchObject({ accepted: true, deliveryId: claim.deliveryId });
    expect(f.roots.work({ sessionId }).questions.items).toHaveLength(0);
    expect(f.roots.work({ sessionId, answered: true }).questions.items).toMatchObject([{ answer: 'Canary', delivery: 'accepted' }]);
    expect((await f.questions.post(sessionId, draft, signal)).answer).toBe('Canary');
    const workerTask = f.db.insert(schema.workspaces).values({ name: 'Check provider', path: tmpdir(), repoId: f.repo.id, taskCreatedBySessionId: sessionId }).returning().get();
    const worker = await f.sessions.create({ repoId: f.repo.id, workspaceId: workerTask.id, name: 'Review', delegatingSessionId: sessionId });
    const evidence = await f.artefacts.publish(workerTask.id, worker.id, { id: 'report', title: 'Review', entry: false, folder: [], parts: [], format: 'text', content: 'v1' }, signal);
    const fromWorker = await f.questions.post(sessionId, { ...draft, requestId: 'worker-brief', brief: undefined, artefact: evidence,
      source: { sessionId: worker.id, requestId: 'provider-question' } }, signal);
    expect(f.roots.work({ sessionId }).questions.items[0].source).toEqual({ sessionId: worker.id, taskId: workerTask.id, name: 'Review', requestId: 'provider-question' });
    await f.artefacts.publish(workerTask.id, worker.id, { id: 'report', title: 'Review', entry: false, folder: [], parts: [], format: 'text', content: 'v2', expectedRevision: evidence.revision }, signal);
    expect(f.artefacts.read(fromWorker.artefact).content).toBe('v1');
    expect(f.roots.work({ sessionId }).tasks.items).toMatchObject([{ id: workerTask.id, sessionId: worker.id }]);
    expect(f.roots.work({ sessionId: peer.session.id }).tasks.items).toHaveLength(0);
    const notice = f.db.insert(schema.sessionCompletionNotices).values({ sessionId: worker.id, recipientId: sessionId, state: 'unconfirmed', outcome: 'completed', replyText: 'Review complete.' }).returning().get();
    const handoffs = f.sessions.delegationHandoffs.outbox;
    expect(f.roots.work({ sessionId }).unconfirmedReturns).toMatchObject([{ assignmentId: notice.id, sessionId: worker.id }]);
    expect(handoffs.collectReturn(peer.session.id, notice.id)).toBeUndefined();
    expect(handoffs.collectReturn(sessionId, notice.id)).toMatchObject({ reply: 'Review complete.' });
    expect(handoffs.collectReturn(sessionId, notice.id)).toMatchObject({ outcome: 'completed' });
    expect(f.roots.work({ sessionId }).unconfirmedReturns).toBeUndefined();
    await expect(f.questions.post(peer.session.id, { ...draft, brief: undefined, artefact: evidence }, signal)).rejects.toThrow();
    f.db.update(schema.sessions).set({ status: 'archived' }).where(eq(schema.sessions.id, sessionId)).run();
    await expect(f.questions.post(sessionId, draft, signal)).rejects.toThrow();
  } finally { await f.close(); }
});
