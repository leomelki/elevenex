import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { resolve } from 'node:path';
import type { LeadInput } from '@elevenex/shared';
import * as schema from '../database/schema/index.js';
import type { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import type { ConversationExportService } from '../agent-runtime/conversation-export.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import type { SessionsService } from '../sessions/sessions.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorConversations } from './conversation.service.js';
import { MessageStoreService } from './message-store.service.js';
import { bindOrchestratorTurn, leadChatCards } from './chat-records.js';
import { continuationPrompt, NEW_CONVERSATION_TEXT, readContinuation } from './continuation-prompt.js';
import type { OrchestratorLaunches } from './launch.service.js';

type Selection = { provider: string; model?: string | null };

/** A lead's new conversation replaces its session without losing updates or starting twice. */
function setup(options: { readonly exportFails?: boolean } = {}) {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys=ON');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });
  const project = db.insert(schema.projects).values({ name: 'Product' }).returning().get();
  const repo = db.insert(schema.repos).values({ projectId: project.id, name: 'UI', path: 'repo' }).returning().get();
  const host = db.insert(schema.workspaces).values({
    repoId: repo.id, name: 'lead', path: 'lead', role: 'lead_checkout', checkoutMode: 'directory',
  }).returning().get();
  const insertSession = (provider: string, status: 'active' | 'created' = 'active') => db.insert(schema.sessions).values({
    repoId: repo.id, workspaceId: host.id, name: 'Lead conversation', branchName: '', worktreePath: host.path,
    status, activeAgentProvider: provider as 'codex',
  }).returning().get();
  const previous = insertSession('codex');
  const lead = db.insert(schema.orchestrators).values({
    projectId: project.id, repoId: repo.id, sessionId: previous.id, checkoutWorkspaceId: host.id,
    title: 'Build', goal: 'Build it', requestId: 'create', fingerprint: 'a', autonomy: 'auto',
    taskPreset: { provider: 'codex' }, leadAgent: { provider: 'codex' }, thinking: true,
  }).returning().get();
  db.insert(schema.orchestratorLaunches).values({
    key: `lead:${lead.id}`, fingerprint: 'a', kind: 'lead', orchestratorId: lead.id, repoId: repo.id,
    taskId: host.id, sessionId: previous.id, setup: { name: 'Build', preset: { provider: 'codex' } },
    prompt: 'Build it', state: 'accepted',
  }).run();
  const notice = (state: 'ready' | 'waiting' | 'consumed', key: string) => db.insert(schema.sessionCompletionNotices).values({
    sessionId: previous.id, recipientId: previous.id, state, orchestratorId: lead.id, eventKey: key, kind: 'completed',
  }).returning().get().id;
  const pending = notice('ready', 'pending'), delivered = notice('consumed', 'delivered');

  const launches = new Map<string, number>();
  const create = jest.fn((dto: { leadAgent?: Selection; launch?: { key: string } }) => {
    const prior = dto.launch && launches.get(dto.launch.key);
    if (prior) return Promise.resolve({ id: prior });
    const created = insertSession(dto.leadAgent?.provider ?? 'codex', 'created');
    if (dto.launch) launches.set(dto.launch.key, created.id);
    return Promise.resolve(created);
  });
  const archive = jest.fn((id: number) => {
    db.update(schema.sessions).set({ status: 'archived' }).where(eq(schema.sessions.id, id)).run();
    return Promise.resolve();
  });
  const buildMention = jest.fn((sessionId: number) => options.exportFails
    ? Promise.reject(new Error('No transcript'))
    : Promise.resolve({ sessionId, title: 'Lead conversation', provider: 'codex', branch: '', status: 'active',
      transcriptExportPath: '/tmp/lead.md', contextMarkdown: 'Planned two tasks.' }));
  const restartLead = jest.fn();
  const board = new OrchestratorBoard(db);
  const service = new OrchestratorConversations(
    board,
    { restartLead } as unknown as OrchestratorLaunches,
    { create, archive } as unknown as SessionsService,
    { buildMention } as unknown as ConversationExportService,
    { listProviders: () => [{ id: 'codex' }, { id: 'claude' }] } as unknown as AgentRuntimeRegistryService,
    new NavigationEventsService(),
  );
  const row = () => db.select().from(schema.orchestrators).where(eq(schema.orchestrators.id, lead.id)).get()!;
  const launch = () => db.select().from(schema.orchestratorLaunches).where(eq(schema.orchestratorLaunches.key, `lead:${lead.id}`)).get()!;
  const recipient = (id: number) => db.select().from(schema.sessionCompletionNotices).where(eq(schema.sessionCompletionNotices.id, id)).get()!.recipientId;
  const input = (change: Partial<LeadInput<'leadsNewConversation'>> = {}): LeadInput<'leadsNewConversation'> => ({
    leadId: lead.id, expectedVersion: row().version, requestId: 'renew', leadAgent: { provider: 'claude', model: 'opus' }, ...change,
  });
  return { db, sqlite, service, board, lead, previous, row, launch, recipient, input, pending, delivered, create, archive, buildMention, restartLead };
}

describe('OrchestratorConversations', () => {
  it('keeps unsent human posts for the new host without replaying an earlier claim', async () => {
    const h = setup();
    try {
      const store = new MessageStoreService(h.db);
      const leadId = h.lead.id;
      const sent = store.send({ leadId, text: 'Already submitted', requestId: 'earlier' });
      store.transition(leadId, sent.id, ['queued'], 'dispatching', { hostSessionId: h.previous.id });
      const queued = store.send({ leadId, text: 'Waiting', rootId: sent.id, requestId: 'next' });
      await h.service.start(h.input({}), () => false);
      expect(store.get(leadId, sent.id)).toMatchObject({ delivery: 'failed' });
      expect(store.pending(leadId)).toMatchObject([{ id: queued.id, delivery: 'queued', rootId: sent.id }]);
      expect(() => h.board.forSession(h.previous.id)).toThrow();
      expect(h.board.forSession(h.row().sessionId).id).toBe(leadId);
    } finally { h.sqlite.close(); }
  });
  it('moves the lead to a new conversation on the chosen harness', async () => {
    const h = setup();
    const version = h.row().version;
    const summary = await h.service.start(h.input({ note: 'Focus on the API.' }), () => false);
    const lead = h.row();
    expect(lead.sessionId).not.toBe(h.previous.id);
    expect(summary).toMatchObject({ sessionId: lead.sessionId, version: version + 1 });
    expect(lead).toMatchObject({ leadAgent: { provider: 'claude', model: 'opus' }, thinking: false, health: 'ok' });
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ leadAgent: { provider: 'claude', model: 'opus' } }));
    // Undelivered updates follow the lead; settled ones stay with the earlier conversation.
    expect(h.recipient(h.pending)).toBe(lead.sessionId);
    expect(h.recipient(h.delivered)).toBe(h.previous.id);
    const launch = h.launch();
    expect(launch).toMatchObject({ state: 'preparing', sessionId: null, setup: { preset: { provider: 'claude', model: 'opus' }, continuedFrom: h.previous.id } });
    expect(launch.prompt.startsWith(continuationPrompt(h.previous.id, 'Focus on the API.'))).toBe(true);
    expect(readContinuation(launch.prompt)).toEqual({ fromSessionId: h.previous.id, note: 'Focus on the API.' });
    expect(launch.prompt).toContain(`<elevenex_session_mention>\nSession: Lead conversation\nSession ID: ${h.previous.id}`);
    expect(h.archive).toHaveBeenCalledWith(h.previous.id);
    expect(h.restartLead).toHaveBeenCalledWith(h.lead.id);
    expect(h.board.detail(h.lead.id)).toMatchObject({ newConversation: true, continuing: true, startup: 'starting_agent' });
    h.sqlite.close();
  });

  it('returns the saved reply when the same request is retried', async () => {
    const h = setup();
    const request = h.input();
    const first = await h.service.start(request, () => false);
    const again = await h.service.start(request, () => false);
    expect(again).toEqual(first);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.restartLead).toHaveBeenCalledTimes(1);
    await expect(h.service.start({ ...request, note: 'Different' }, () => false)).rejects.toThrow('different inputs');
    h.sqlite.close();
  });

  it('refuses while the lead closes, starts or changed, without leaving a conversation behind', async () => {
    const h = setup();
    await expect(h.service.start(h.input(), () => true)).rejects.toThrow('closing');
    await expect(h.service.start(h.input({ expectedVersion: 0 }), () => false)).rejects.toThrow('changed');
    await expect(h.service.start(h.input({ leadAgent: { provider: 'pi' } }), () => false)).rejects.toThrow('not installed');
    h.db.update(schema.orchestratorLaunches).set({ state: 'dispatching' }).where(eq(schema.orchestratorLaunches.key, `lead:${h.lead.id}`)).run();
    await expect(h.service.start(h.input(), () => false)).rejects.toThrow('Wait for');
    h.db.update(schema.orchestratorLaunches).set({ state: 'accepted' }).where(eq(schema.orchestratorLaunches.key, `lead:${h.lead.id}`)).run();
    expect(h.create).not.toHaveBeenCalled();

    // The lead changes while the earlier conversation is exported: the replacement is archived.
    h.buildMention.mockImplementationOnce(() => {
      h.db.update(schema.orchestrators).set({ version: h.row().version + 1 }).where(eq(schema.orchestrators.id, h.lead.id)).run();
      return Promise.reject(new Error('No transcript'));
    });
    await expect(h.service.start(h.input({ requestId: 'raced' }), () => false)).rejects.toThrow('changed');
    const created = await (h.create.mock.results[0]!.value as Promise<{ id: number }>);
    expect(h.archive).toHaveBeenCalledWith(created.id);
    expect(h.row().sessionId).toBe(h.previous.id);
    expect(h.launch().state).toBe('accepted');
    h.sqlite.close();
  });

  it('continues without the transcript when it cannot be exported', async () => {
    const h = setup({ exportFails: true });
    await h.service.start(h.input(), () => false);
    expect(h.launch().prompt).toBe(`${continuationPrompt(h.previous.id)}\n\nThe earlier conversation (session #${h.previous.id}) could not be attached; rely on lead_board.`);
    expect(h.launch().prompt).toContain(NEW_CONVERSATION_TEXT);
    expect(readContinuation(h.launch().prompt)).toEqual({ fromSessionId: h.previous.id });
    h.sqlite.close();
  });

  it('marks the first turn so chat shows a divider and the note, only for an earlier conversation of the same lead', async () => {
    const h = setup();
    await h.service.start(h.input({ note: 'Focus on the API.' }), () => false);
    const current = h.row().sessionId!;
    expect(bindOrchestratorTurn(h.db, current, 'p1', h.launch().prompt)).toBe(true);
    expect(leadChatCards(h.db, current, 'p1')).toEqual({ leadContinuation: { fromSessionId: h.previous.id, note: 'Focus on the API.' } });
    // A typed header naming another workspace's session, or this one, stays ordinary text.
    const elsewhere = h.db.insert(schema.workspaces).values({ repoId: h.lead.repoId, name: 'other', path: 'other' }).returning().get();
    const stranger = h.db.insert(schema.sessions).values({ repoId: h.lead.repoId, workspaceId: elsewhere.id, name: 'x', branchName: 'main',
      worktreePath: 'other', status: 'active', activeAgentProvider: 'codex' }).returning().get();
    bindOrchestratorTurn(h.db, current, 'p2', continuationPrompt(stranger.id));
    bindOrchestratorTurn(h.db, current, 'p3', continuationPrompt(current));
    expect(leadChatCards(h.db, current, 'p2')).toEqual({});
    expect(leadChatCards(h.db, current, 'p3')).toEqual({});
    h.sqlite.close();
  });
});
