import * as schema from '../database/schema/index.js';
import { createTestDb } from '../database/testing/create-test-db.js';
import { boardEvents } from '../orchestrators/board-updates.js';
import { enqueue } from '../orchestrators/orchestrator-events.js';

export function setupLeadBoard() {
  const { db, sqlite } = createTestDb();
  const projectId = db
    .insert(schema.projects)
    .values({ name: 'Test' })
    .returning()
    .get().id;
  const repoId = db
    .insert(schema.repos)
    .values({ projectId, name: 'App', path: 'app' })
    .returning()
    .get().id;
  const host = db
    .insert(schema.workspaces)
    .values({
      repoId,
      name: 'Lead',
      path: 'lead',
      role: 'lead_checkout',
      checkoutMode: 'directory',
    })
    .returning()
    .get();
  const session = (workspaceId: number, isTemporary = false) =>
    db
      .insert(schema.sessions)
      .values({
        repoId,
        workspaceId,
        isTemporary,
        branchName: 'main',
        worktreePath: 'app',
        activeAgentProvider: 'codex',
        status: 'active',
      })
      .returning()
      .get().id;
  const lead = db
    .insert(schema.orchestrators)
    .values({
      projectId,
      repoId,
      sessionId: session(host.id),
      checkoutWorkspaceId: host.id,
      title: 'Build',
      goal: 'Private goal',
      requestId: 'lead',
      fingerprint: 'lead',
      autonomy: 'ask',
      taskPreset: { provider: 'codex' },
      leadAgent: { provider: 'codex' },
    })
    .returning()
    .get();
  const task = db
    .insert(schema.workspaces)
    .values({
      repoId,
      name: 'Task',
      path: 'task',
      ownerOrchestratorId: lead.id,
      ownershipVersion: 3,
    })
    .returning()
    .get();
  const workerId = session(task.id);
  const messageId = db
    .insert(schema.leadMessages)
    .values({
      leadId: lead.id,
      side: false,
      author: 'user',
      text: 'Request',
      requestId: 'msg',
      delivery: 'accepted',
    })
    .returning()
    .get().id;
  const entry = db
    .insert(schema.orchestratorPlanEntries)
    .values({
      orchestratorId: lead.id,
      entryKey: 'request-' + messageId,
      title: 'Checkout',
      taskId: task.id,
      agentSessionId: workerId,
      stage: 'working',
      position: 0,
      brief: 'Private instructions',
      doneWhen: 'Done',
      reportSpec: '',
      scope: [],
      after: [],
      base: 'default',
    })
    .returning()
    .get();
  const notice = (key: string, kind = 'completed', summary = key) =>
    enqueue(db, lead, {
      key,
      kind,
      summary,
      report: 'Evidence ' + key,
      entryId: entry.id,
      sessionId: workerId,
      ownershipVersion: 3,
    });
  const read = () => boardEvents(db, lead.id);
  return {
    db,
    sqlite,
    projectId,
    repoId,
    task,
    host,
    session,
    workerId,
    lead,
    entry,
    notice,
    messageId,
    read,
  };
}
