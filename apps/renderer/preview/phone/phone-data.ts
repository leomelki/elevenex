import type { LeadCard, SessionChatItem, WorkspaceProject, WorkspaceSession, WorkspaceTaskRow } from '@elevenex/shared';
import { chatItem, chatState, workspaceSession, workspaceTask } from '../../src/app/testing/samples';

export const projects: WorkspaceProject[] = [
  { id: 1, name: 'Atlas', agentInstructions: null, appearance: { hue: 'ocean' } },
  { id: 2, name: 'Orbit', agentInstructions: null, appearance: { hue: 'pine' } },
  { id: 3, name: 'Slate', agentInstructions: null, appearance: { hue: 'plum' } },
];
export const changes = [
  { path: 'src/billing/retry.ts', add: 12, del: 3, status: 'M' as const },
  { path: 'src/billing/retry.test.ts', add: 6, del: 1, status: 'M' as const },
];
export const revision = 'b'.repeat(64);
export const questionId = '2456a763-e49d-4c48-b339-a855ec3f6222';
const minute = (ago: number) => new Date(Date.now() - 60_000 * ago).toISOString();
const descriptions: readonly [number, string, string, WorkspaceSession['status'], number][] = [
  [1, 'Checkout reliability', 'Retry failed payments', 'review', 2],
  [2, 'Offline maps', 'Choose download limits', 'attention', 3],
  [2, 'Navigation polish', 'Smooth map zoom', 'running', 0],
  [3, 'Notebook sync', 'Restore pinned notes', 'running', 1],
  [1, 'Reporting', 'Faster exports', 'running', 4],
  [2, 'Offline maps', 'Rebuild the search index', 'done', 8],
  [3, 'Shared notebooks', 'Sort shared notebooks', 'done', 19],
  [1, 'Background workers', 'Trim worker logs', 'done', 26],
  [2, 'Route suggestions', 'Label alternate routes', 'done', 34],
  [1, 'Team management', 'Reconcile pending invitations', 'done', 45],
  [2, 'Keyboard shortcuts', 'Support external keyboards', 'done', 53],
  [3, 'Offline file sync', 'Preserve older attachments', 'done', 68],
  [1, 'Receipt layouts', 'Right-align invoice totals', 'done', 79],
  [1, 'Checkout history', 'Find duplicate receipts', 'done', 88],
  [3, 'Notebooks', 'Import meeting notes from the shared archive', 'done', 100],
  [3, 'Export documents', 'PDF footnotes', 'done', 134],
  [2, 'Accessibility', 'Name map controls', 'done', 220],
  [1, 'Scheduled transfers', 'Keep the original time zone', 'done', 260],
];

export function startingTasks(): WorkspaceTaskRow[] {
  return descriptions.map(([projectId, name, title, status, age], index) => {
    const id = 11 + index, project = projects[projectId - 1]!, updatedAt = minute(age);
    const branchName = index === 0 ? 'fix/retries' : 'work/' + name.toLowerCase().replaceAll(' ', '-');
    const first = workspaceSession(101 + index, id, { name: title, status, updatedAt, provider: index === 3 ? 'claude' : 'codex' });
    const extra = workspaceSession(201, 11, { name: 'Check the idempotency key', updatedAt: minute(38) });
    return { ...workspaceTask(id, { projectId, name, projectName: project.name, repoId: projectId, repoName: project.name.toLowerCase(),
      updatedAt, position: index, branchName }), sessions: { items: index ? [first] : [extra, first], nextCursor: null, archived: !index } };
  });
}
export const archived = workspaceSession(301, 11, { name: 'Previous payment handler', status: 'archived', updatedAt: minute(800), archivedAt: minute(640) });

export function cards(answered: boolean): LeadCard[] {
  return [
    { task: 12, session: 102, title: 'Offline maps', project: 2, projectName: 'Orbit', next: 'Set a size limit',
      revision: answered ? 2 : 1, paused: false, children: [], done: 0,
      question: answered ? null : { id: questionId, created: Date.now() - 50_000, deferred: false, urgent: true,
        blocked: 2, title: 'Which maps should we save for offline use?', reason: 'Two agents need a download limit.' } },
    { task: 11, session: 101, title: 'Retry failed payments', project: 1, projectName: 'Atlas', next: 'Review retries',
      headline: 'Retries now skip declined cards. All 34 tests pass.', revision: 3, paused: false, question: null,
      children: [], done: 2, checks: ['passed', 'passed'] },
  ];
}

export function detail(card: LeadCard) {
  return { goal: {
    ...card, summary: card.title, brief: card.title, changes: [], workers: [], used: 2, candidate: 'b'.repeat(40),
    criteria: [], proof: null, branch: 'work/maps', moments: [], undo: card.revision === 2 ? { chosen: 'Route areas' } : null,
    limits: { parallel: null, assignments: null, integrate: true, builder: null, verifier: null, investigator: null },
    question: card.question && { ...card.question, choice: {
      title: card.question.title, reason: 'The download and sync agents need a size limit.',
      evidence: 'A small phone had 100 MB free after the storage test.', waiting: '2 agents waiting',
      continues: 'Map styling can continue.', measures: ['Storage'], recommend: 0, delegable: false,
      options: [
        { title: 'Route areas', risk: 'Detours may need a network connection.', values: ['42 MB per route'], impacts: [] },
        { title: 'Entire cities', risk: 'Works anywhere inside the city.', values: ['280 MB per city'], impacts: [] },
      ],
    } },
  }, problem: null, live: [], talks: [] };
}

export function conversation(row: WorkspaceSession, sent: readonly string[], cursor: string, created: boolean, lead: boolean) {
  const special = row.id === 101;
  const items: SessionChatItem[] = created ? [] : [
    chatItem('p1', 'user', special ? 'Handle failed payments without charging anyone twice.' : 'Please take a look at ' + row.name.toLowerCase() + '.', {
      timestamp: minute(6), ...(special ? { turnChanges: { files: changes, total: 2 } } : {}),
    }),
    chatItem('a1', 'assistant', special
      ? 'I added a retry for network errors. The same payment key follows every attempt. Declined cards stop immediately.\n\n**34 tests passed** in 6.2 seconds.\n\nOne thing to check before merging is the wait between attempts. It starts at two seconds in [retry.ts](src/billing/retry.ts#L3).'
      : row.status === 'running' ? 'I’m checking the edge cases and running the focused tests.' : 'The changes are ready for a review.', { timestamp: minute(2) }),
  ];
  for (const [i, message] of sent.entries()) {
    items.push(chatItem('user-' + i, 'user', message, { timestamp: minute(0) }),
      chatItem('answer-' + i, 'assistant', lead && !i ? 'I’ll plan the work and bring decisions back here.' : 'I’ll follow up on that.',
        { timestamp: minute(0) }));
  }
  return { taskId: row.taskId, sessionId: row.id, cursor, reset: true, items, events: [], before: null, next: null,
    state: chatState({ provider: row.provider, providers: [{id: row.provider, label: row.provider === 'claude' ? 'Claude Code' : 'Codex'}],
      permission: row.id === 3001 && row.status === 'attention' ? {
        id: 'preview-tiles', title: 'Rebuild offline tiles?', description: 'Refresh Cedar Pass before the next download.',
        input: 'pnpm build:tiles', allowAlways: false,
      } : null,
      providerLocked: true, phase: row.status === 'running' ? 'running' : 'idle', model: 'gpt-6', permissionMode: 'Ask first', permissionModes: ['Ask first'] }) };
}
