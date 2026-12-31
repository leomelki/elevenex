import { afterEach, describe, expect, it } from 'vitest';
import { WorkFixture, accepted, problem, response } from '../../../../preview/phone/work/work-fixture';
import { cards } from '../../../../preview/phone/phone-data';
import { workspaceSession, workspaceTask } from '../../testing/samples';
import { recoveryChoices } from './setup.component';
import { deferredReply, launch, resetPhone } from '../../../../preview/phone/work/work-test';

const root = workspaceSession(700, 71, { name: 'Write tests' });
const child = workspaceSession(701, 71, { name: 'Try on Windows', parentSessionId: root.id, order: 0 });
const other = workspaceSession(703, 71, { name: 'Document the fix' });
const archived = workspaceSession(702, 71, { name: 'Compare options', status: 'archived' });

describe('phone task and session lifecycle', () => {
  afterEach(resetPhone);

  it('keeps a project task filter when visiting another tab, then opens the selected session in Chat', async () => {
    const phone = launch('/projects/1');
    await phone.set('task-search', 'reporting');
    await phone.wait('task-15');
    expect(phone.find('task-11')).toBeNull();
    await phone.tab('tools');
    await phone.tab('projects');
    await phone.wait('task-search');
    expect(phone.field('task-search').value).toBe('reporting');
    await phone.click('task-15');
    await phone.click('session-105');
    await phone.wait('ex-phone-chat textarea');
    expect(location.pathname).toBe('/threads/15/105');
    expect(phone.host.writes('/tasks')).toEqual([]);
    expect(phone.host.writes('/sessions')).toEqual([]);
  });

  it('keeps an archived conversation in Threads even when another session owns a lead', async () => {
    const phone = launch('/tasks/11');
    await phone.wait('lead-owner');
    await phone.click('archive-sessions');
    await phone.click('session-301');
    await phone.wait('ex-phone-chat footer');
    expect(location.pathname).toBe('/threads/11/301');
    await phone.tab('desk');
    await phone.tab('threads');
    expect(location.pathname).toBe('/threads/11/301');
  });

  it('creates a named session on the requested task after an interruption and opens its real chat', async () => {
    const host = new WorkFixture();
    host.task([root]);
    const phone = launch('/tasks/71', host);
    await phone.click('new-session');
    await phone.set('session-name', 'Test newer versions');
    await phone.tab('desk');
    await phone.tab('projects');
    await phone.wait('session-name');
    expect(phone.field('session-name').value).toBe('Test newer versions');
    await phone.click('create-session');
    await phone.wait('ex-phone-chat textarea');
    expect(location.pathname).toBe('/threads/71/905');
    expect(host.writes('/sessions').map(call => call.body)).toEqual([{ taskId: 71, name: 'Test newer versions' }]);
    expect(host.phone.sent).toEqual([]);
  });

  it('does not navigate on a delayed create or resubmit an unconfirmed session', async () => {
    const host = new WorkFixture();
    host.task([root]);
    const delayed = deferredReply();
    host.on('POST', '/sessions', () => delayed.promise);
    const phone = launch('/tasks/71', host);
    await phone.click('new-session');
    await phone.set('session-name', 'Verify collision');
    await phone.click('create-session');
    await phone.until(() => host.writes('/sessions').length === 1);
    await phone.tab('threads');
    delayed.resolve(problem('Unknown', 502));
    await phone.wait('ex-phone-threads input');
    expect(location.pathname).toBe('/threads');
    await phone.tab('projects');
    await phone.click('check-task');
    await phone.wait('new-session');
    expect(host.writes('/sessions')).toHaveLength(1);
    expect(phone.find('create-session')).toBeNull();
  });

  it('changes the task name and stage with independent receipts, and can keep a temporary task', async () => {
    const host = new WorkFixture();
    const current = host.task([root], { temporary: true });
    host.on('PATCH', '/tasks/71', ({ body }) => current.update({ name: String(body['name']) }));
    host.on('PATCH', '/tasks/71/stage', () => current.update({ stage: 'waiting' }));
    host.on('POST', '/tasks/71/keep-open', () => current.update({ temporary: undefined }));
    const phone = launch('/tasks/71', host);
    await phone.click('edit-task');
    await phone.set('rename-task', 'Cross-platform checks');
    await phone.click('stage-waiting');
    await phone.click('save-task');
    await phone.wait('edit-task');
    expect(phone.element.textContent).toContain('Cross-platform checks');
    expect(phone.element.textContent).toContain('Waiting');
    expect(host.writes('/tasks/71/stage')[0]?.body).toEqual({ stage: 'waiting' });
    await phone.click('keep-task');
    expect(host.writes('/tasks/71/keep-open')).toHaveLength(0);
    await phone.click('confirm-keep');
    await phone.wait('edit-task');
    expect(phone.find('keep-task')).toBeNull();
  });

  it('keeps local edits across tabs and prevents a stale stage or name from being saved silently', async () => {
    const host = new WorkFixture(), current = host.task([root]);
    const phone = launch('/tasks/71', host);
    await phone.click('edit-task');
    await phone.set('rename-task', 'Cross-platform checks');
    await phone.click('stage-waiting');
    await phone.tab('desk');
    current.update({ name: 'A new title', stage: 'planned' });
    await phone.tab('projects');
    await phone.wait('keep-edits');
    expect(phone.field('rename-task').value).toBe('Cross-platform checks');
    expect(phone.find('stage-waiting')?.getAttribute('aria-pressed')).toBe('true');
    expect(phone.find('save-task')?.matches(':disabled')).toBe(true);
    await phone.click('accept-task');
    expect(phone.field('rename-task').value).toBe('A new title');
    expect(phone.find('stage-planned')?.getAttribute('aria-pressed')).toBe('true');
    expect(host.writes('/tasks/71')).toEqual([]);
    expect(host.writes('/tasks/71/stage')).toEqual([]);
  });

  it('reads nested and older sessions in order and moves a leaf into another group', async () => {
    const host = new WorkFixture();
    const initial = [{ ...root, childCount: 1 }, other];
    const current = host.task(initial, { sessions: { items: initial, nextCursor: 'older', archived: true } });
    host.on('GET', '/tasks/71/sessions', ({ query }) => {
      const items = query.get('view') === 'children' ?
        [{ ...child, parentSessionId: Number(query.get('parent')) }] : [workspaceSession(699, 71)];
      return response({ items, nextCursor: null });
    });
    host.on('POST', '/tasks/71/sessions/701/parent', () => {
      const moved = { ...child, parentSessionId: other.id };
      current.update({ sessions: { items: [root, { ...other, childCount: 1 }, moved], nextCursor: null, archived: true } });
      return response(moved);
    });
    const phone = launch('/tasks/71', host);
    await phone.click('nested-700');
    await phone.wait('session-701');
    await phone.click('nested-700');
    expect(phone.find('session-701')).toBeNull();
    await phone.tab('desk');
    await phone.tab('projects');
    await phone.wait('nested-700');
    expect(phone.find('session-701')).toBeNull();
    await phone.click('nested-700');
    await phone.wait('session-701');
    await phone.click('older-sessions');
    await phone.wait('session-699');
    expect(document.activeElement).toBe(phone.find('session-699'));
    const order = () => [...phone.element.querySelectorAll<HTMLElement>('[data-focus^="session-"]')].map(el => el.dataset['focus']);
    expect(order()).toEqual(['session-699', 'session-700', 'session-701', 'session-703']);
    await phone.click('manage-701');
    await phone.click('move-session');
    await phone.set('destination', '703');
    await phone.click('confirm-move');
    await phone.wait('session-701');
    expect(order()).toEqual(['session-700', 'session-703', 'session-701']);
    expect(host.writes('/tasks/71/sessions/701/parent')[0]?.body).toEqual({ parentSessionId: other.id });
  });

  it('names running nested agents at confirmation, archives once and restores one conversation', async () => {
    const host = new WorkFixture();
    const current = host.task([{ ...root, childCount: 2, activeChildAgents: [701, 704], status: 'running' }]);
    const path = '/tasks/71/sessions/700/';
    host.on('POST', path + 'archive', () => {
      current.update({ sessions: { items: [], archived: true, nextCursor: null } });
      return accepted();
    });
    host.on('GET', '/tasks/71/sessions', () => response({ items: [{ ...root, status: 'archived' }, archived], nextCursor: null }));
    host.on('POST', path + 'restore', () => {
      current.update({ sessions: { items: [root], archived: false, nextCursor: null } });
      return response(root);
    });
    const phone = launch('/tasks/71', host);
    await phone.click('manage-700');
    await phone.click('archive-session');
    expect(phone.element.textContent).toContain('2 nested agents');
    expect(host.writes(path + 'archive')).toHaveLength(0);
    await phone.click('confirm-archive');
    await phone.wait('session-702');
    expect(host.writes(path + 'archive').map(call => call.body)).toEqual([{
      confirmStop: true, includeChildren: true, stopAgents: [701, 704],
    }]);
    await phone.click('manage-700');
    await phone.click('restore-session');
    await phone.click('confirm-restore');
    await phone.wait('session-700');
    expect(host.writes(path + 'restore')).toHaveLength(1);
  });

  it('reserves an off-page worker for its owning lead even if ownership changed after opening the editor', async () => {
    const host = new WorkFixture();
    host.task([root]);
    const phone = launch('/tasks/71', host);
    await phone.click('edit-task');
    await phone.set('rename-task', 'Changed');
    const team = { ...cards(false)[0]!, children: [{ task: 71, session: root.id, name: root.name }] };
    host.on('GET', '/leads', ({ query }) => response({
      items: [], more: false, pinned: query.get('task') === '71' ? [team] : [], optionalLeadLimits: true,
    }));
    await phone.click('save-task');
    await phone.wait('lead-owner');
    expect(host.writes('/tasks/71')).toEqual([]);
    expect(phone.find('new-session')).toBeNull();
    expect(phone.find('close-task')).toBeNull();
    expect(phone.find('manage-700')).toBeNull();
    await phone.click('lead-owner');
    await phone.wait('ex-phone-chat textarea');
    expect(location.pathname).toBe('/desk/threads/12/102');
  });

  it('checks dirty, staged and running effects again before sending exact app consent, and can reopen', async () => {
    const host = new WorkFixture();
    const current = host.task([root]);
    const close = { taskId: 71, running: 1, terminals: 2, actions: 0, sessions: 1, apps: 1, uncommitted: 3, unpushed: 2 };
    let revision = 'a';
    host.on('GET', '/tasks/71/close-preview', () => response(close));
    host.on('POST', '/tasks/71/commit-preview', () => response({
      taskId: 71, revision: revision.repeat(64), total: 3, matches: 3, unstaged: 2,
      items: [], nextCursor: null, running: [], selected: { files: 1, add: 2, del: 1, staged: 1, unstaged: 0 },
    }));
    host.on('POST', '/tasks/71/finish', () => current.update({ state: 'finished', archivedAt: '2026-03-01',
      keptWorkspace: { path: '/code/work', reason: 'Changes were kept.' } }));
    host.on('POST', '/tasks/71/reopen', () => current.update({ state: 'ready', archivedAt: null, keptWorkspace: undefined }));
    const phone = launch('/tasks/71', host);
    await phone.click('close-task');
    await phone.wait('confirm-close');
    expect(phone.find('confirm-close')?.matches(':disabled')).toBe(true);
    expect(phone.element.textContent).toContain('1 staged');
    await phone.click('keep-changes');
    revision = 'b';
    await phone.click('confirm-close');
    await phone.until(() => phone.element.textContent?.includes('effects changed'));
    expect(host.writes('/tasks/71/finish')).toEqual([]);
    expect(phone.find('confirm-close')?.matches(':disabled')).toBe(true);
    await phone.click('keep-changes');
    await phone.click('confirm-close');
    await phone.wait('reopen-task');
    expect(host.writes('/tasks/71/finish').map(request => request.body)).toEqual([{ confirmStop: true, confirmedApps: 1 }]);
    expect(phone.element.textContent).toContain('/code/work');
    await phone.click('reopen-task');
    expect(host.writes('/tasks/71/reopen')).toHaveLength(0);
    await phone.click('confirm-reopen');
    await phone.wait('new-session');
    expect(host.writes('/tasks/71/reopen')).toHaveLength(1);
  });

  it('only uses the exact saved revision after explicit setup consent', async () => {
    const host = new WorkFixture();
    const savedCommit = 'a'.repeat(40);
    const current = host.task([], { state: 'failed', setupIssue: {
      code: 'other', message: 'Base fetch failed', canUseSavedRef: true, savedCommit, canUseSnapshot: false,
    } });
    host.on('POST', '/tasks/71/retry', () => current.update({ state: 'preparing', setupIssue: undefined }));
    const phone = launch('/tasks/71', host);
    await phone.click('setup-use-saved-ref');
    expect(phone.element.textContent).toContain(savedCommit);
    expect(host.writes('/tasks/71/retry')).toHaveLength(0);
    await phone.click('confirm-setup');
    await phone.until(() => host.writes('/tasks/71/retry').length);
    expect(host.writes('/tasks/71/retry')[0]?.body).toEqual({ recovery: 'use-saved-ref', savedCommit });
    expect(host.phone.sent).toEqual([]);
  });

  it('never grants an implicit external checkout, snapshot or saved revision', () => {
    const issue = { code: 'external-checkout' as const, canUseSnapshot: true, message: 'Dirty checkout', canUseSavedRef: true };
    const failed = workspaceTask(4, { state: 'failed', setupIssue: issue });
    expect(recoveryChoices(failed).map(item => item.recovery)).toEqual(['snapshot', 'use-existing']);
    expect(recoveryChoices({ ...failed, setupIssue: { ...issue, closeFailed: true } })).toEqual([]);
    expect(recoveryChoices({ ...failed, state: 'ready' })).toEqual([]);
  });

  it('rejects a workspace change if the offered checkout changed during consent', async () => {
    const host = new WorkFixture();
    const issue = { code: 'external-checkout' as const, message: 'Already checked out', workspacePath: '/work/first', canUseSnapshot: true };
    const saved = host.task([], { state: 'failed', setupIssue: issue });
    const shell = deferredReply(), stale = response(saved.row());
    host.on('GET', '/tasks/71', () => shell.promise);
    const phone = launch('/tasks/71', host);
    await phone.click('setup-use-existing');
    await phone.until(() => host.calls.some(item => item.path === '/tasks/71'));
    saved.update({ setupIssue: { ...issue, workspacePath: '/work/other' } });
    await phone.click('confirm-setup');
    await phone.until(() => phone.element.textContent?.includes('/work/other'));
    shell.resolve(stale);
    await phone.app.whenStable();
    expect(host.writes('/tasks/71/retry')).toEqual([]);
    expect(phone.element.textContent).not.toContain('/work/first');
    expect(phone.find('confirm-setup')).toBeNull();
  });

  it('withdraws session consent when another agent starts while the confirmation is open', async () => {
    const phone = launch('/tasks/18');
    await phone.click('manage-108');
    await phone.click('archive-session');
    await phone.wait('confirm-archive');
    await phone.live();
    phone.host.phone.update(108, 'running');
    await phone.until(() => phone.element.textContent?.includes('session changed'));
    expect(phone.find('confirm-archive')).toBeNull();
    expect(phone.host.writes('/tasks/18/sessions/108/archive')).toEqual([]);
  });
});
