import { afterEach, describe, expect, it } from 'vitest';
import { WorkFixture, accepted, branch, problem, projectDetail, projectsPage, repository, response } from '../../../../preview/phone/work/work-fixture';
import { deferredReply, launch, resetPhone } from '../../../../preview/phone/work/work-test';

const note = 'Keep attachments available offline.';
const remote = branch('origin/topic', { ref: 'refs/remotes/origin/topic', remoteBranch: 'topic' });
const git = (taskId: number, files = 0) => response({
  taskId, files, branch: 'work/' + taskId, upstream: null, ahead: 0, behind: 0, additions: files,
  deletions: 0, conflicted: false, changesRevision: '0'.repeat(64),
});

describe('start work through the phone shell', () => {
  afterEach(resetPhone);

  it('pins the selected repository across tab interruptions and opens the returned task and session exactly once', async () => {
    const phone = launch('/new');
    await phone.until(() => phone.find('project')?.textContent?.includes('Slate'));
    await phone.set('project', '3');
    await phone.set('brief', note);
    await phone.tab('desk');
    await phone.tab('projects');
    await phone.wait('brief');
    expect(phone.field('brief').value).toBe(note);
    expect(phone.field('project').value).toBe('3');
    await phone.click('start');
    await phone.wait('ex-phone-chat textarea');
    expect(location.pathname).toBe('/threads/29/119');
    expect(phone.host.writes('/tasks')).toHaveLength(1);
    expect(phone.host.writes('/tasks')[0]?.body).toMatchObject({ repoId: 3, name: note, mode: 'new' });
    expect(phone.host.phone.sent).toEqual([119]);
    expect(phone.host.writes('/tasks/29/sessions/119/chat')[0]?.body).toMatchObject({ text: note, queue: false });
    await phone.tab('projects');
    await phone.wait('brief');
    expect(phone.field('brief').value).toBe('');
  });

  it('starts on an anchored project outside the rail with no first-page substitution', async () => {
    const host = new WorkFixture(), project = { id: 76, name: 'Old library', agentInstructions: null };
    host.on('GET', '/projects', ({ query }) => query.get('cursor') ? projectsPage([project], true) :
      projectsPage([{ id: 1, name: 'Atlas', agentInstructions: null }], false, 'next'));
    host.on('GET', '/projects/76', () => response(projectDetail(project, repository(76, 'Docs', 761), repository(76, 'Tools', 762))));
    host.on('POST', '/tasks', () => problem('Pick a more specific branch.'));
    const phone = launch('/projects', host);
    await phone.click('next-projects');
    await phone.click('project-76');
    await phone.click('new-work');
    await phone.wait('repository');
    expect(phone.field('project').value).toBe('76');
    await phone.set('repository', '762');
    await phone.set('brief', note);
    await phone.click('start');
    await phone.until(() => phone.element.textContent?.includes('Pick a more specific branch.'));
    expect(host.writes('/tasks')[0]?.body['repoId']).toBe(762);
    expect(phone.field('brief').value).toBe(note);
    expect(host.phone.sent).toEqual([]);
  });

  it('keeps the single-project Desk shortcut ready after leaving a new project unfinished', async () => {
    const host = new WorkFixture();
    host.on('GET', '/projects', () => projectsPage([{ id: 1, name: 'Atlas', agentInstructions: null }]));
    host.on('GET', '/folders', () => response([]));
    const phone = launch('/projects', host);
    await phone.click('add-project');
    await phone.set('folder', '/code/');
    await phone.tab('desk');
    await phone.click('[aria-label="New work"]');
    await phone.set('brief', note);
    await phone.click('ex-phone-new-work footer button');
    await phone.wait('ex-phone-chat textarea');
    expect(location.pathname).toBe('/threads/29/119');
    expect(host.writes('/tasks')[0]?.body['repoId']).toBe(1);
    expect(host.writes('/projects')).toEqual([]);
    await phone.tab('projects');
    await phone.tab('projects');
    await phone.click('add-project');
    await phone.wait('folder');
    expect(phone.field('folder').value).toBe('/code/');
  });

  it('pins a selection independently of the visible project page in the quick form', async () => {
    const host = new WorkFixture();
    const atlas = { id: 1, name: 'Atlas', agentInstructions: null };
    const slate = { id: 3, name: 'Slate', agentInstructions: null };
    host.on('GET', '/projects', ({ query }) => query.get('cursor') === 'later' ? projectsPage([slate], true) :
      projectsPage([atlas], false, 'later'));
    const phone = launch('/new', host);
    await phone.set('brief', note);
    await phone.wait('[data-focus="start"]:enabled');
    await phone.click('more-projects');
    await phone.until(() => phone.find('project')?.textContent?.includes(slate.name));
    expect(phone.field('project').value).toBe('1');
    await phone.set('project', '3');
    await phone.click('first-projects');
    await phone.wait('[data-focus="start"]:enabled');
    expect(phone.field('project').value).toBe('3');
    await phone.click('start');
    await phone.wait('ex-phone-chat textarea');
    expect(host.writes('/tasks')[0]?.body['repoId']).toBe(3);
  });

  it('keeps a paused task separate from an unsent brief at the same route', async () => {
    const host = new WorkFixture();
    host.on('GET', '/tasks/29/git', () => git(29));
    const phone = launch('/new', host);
    await phone.set('brief', note);
    await phone.click('task-options');
    await phone.click('manual');
    await phone.click('start');
    await phone.click('save-for-later');
    await phone.wait('brief-task-29');
    await phone.click('new-work');
    await phone.set('brief', 'Different task');
    await phone.set('project', '3');
    await phone.tab('projects');
    await phone.click('brief-task-29');
    await phone.wait('brief');
    expect(phone.field('brief').value).toBe(note);
    await phone.click('start');
    expect(host.phone.sent).toEqual([]);
    await phone.click('start');
    await phone.wait('ex-phone-chat textarea');
    expect(host.phone.sent).toEqual([119]);
    expect(host.writes('/tasks')).toHaveLength(1);
    await phone.tab('projects');
    await phone.tab('projects');
    await phone.click('saved-brief-0');
    await phone.wait('brief');
    expect(phone.field('brief').value).toBe('Different task');
    expect(phone.field('project').value).toBe('3');
  });

  it('ignores a superseded branch search and clears the choice when the repository changes', async () => {
    const host = new WorkFixture(), delayed = deferredReply();
    host.on('GET', '/branches', ({ query }) => query.get('query') === 'other' ? response([branch('other')]) : delayed.promise);
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.click('task-options');
    await phone.click('choose-existing');
    await phone.until(() => host.calls.some(item => item.path === '/branches'));
    await phone.set('branch-search', 'other');
    await phone.wait('[aria-label="Local branch other"]');
    delayed.resolve(response([remote]));
    await phone.app.whenStable();
    expect(phone.find('[aria-label="Remote branch origin/topic"]')).toBeNull();
    await phone.click('[aria-label="Local branch other"]');
    await phone.set('project', '3');
    await phone.click('start');
    await phone.wait('ex-phone-chat textarea');
    expect(host.writes('/tasks')[0]?.body).toMatchObject({ repoId: 3, mode: 'new' });
    expect(host.writes('/tasks')[0]?.body).not.toHaveProperty('branchName');
  });

  it('does not continue into a prompt when task creation finishes on another tab', async () => {
    const host = new WorkFixture(), delayed = deferredReply();
    let task: Response | undefined;
    host.on('POST', '/tasks', async call => {
      task = await call.original();
      return delayed.promise;
    });
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.click('start');
    await phone.until(() => !!task);
    await phone.tab('threads');
    delayed.resolve(task!);
    await phone.wait('ex-phone-threads input');
    await phone.tab('projects');
    await phone.wait('saved-task');
    expect(host.phone.sent).toEqual([]);
    expect(host.writes('/tasks')).toHaveLength(1);
    await phone.click('start');
    await phone.until(() => phone.find('start')?.textContent?.includes('Send brief'));
    expect(host.phone.sent).toEqual([]);
    expect(host.writes('/tasks')).toHaveLength(1);
  });

  it('discards an old lease reply and checks the same creation receipt on the renewed lease', async () => {
    const host = new WorkFixture(), delayed = deferredReply();
    let task: Response | undefined;
    host.on('POST', '/tasks', async call => {
      task = await call.original();
      return delayed.promise;
    });
    host.on('GET', '/task-requests', async () => response({ task: await task!.clone().json() }));
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.click('start');
    await phone.until(() => !!task);
    await phone.live();
    host.phone.expire();
    await phone.until(() => host.phone.opens > 1);
    delayed.resolve(task!.clone());
    await phone.until(() => phone.find('start')?.textContent?.includes('Check task'));
    expect(phone.field('brief').value).toBe(note);
    expect(host.phone.sent).toEqual([]);
    await phone.click('start');
    await phone.wait('saved-task');
    expect(host.writes('/tasks')).toHaveLength(1);
    expect(host.phone.sent).toEqual([]);
    expect(host.calls.find(item => item.path === '/task-requests')?.query.get('requestId')).toBe(host.writes('/tasks')[0]?.body['requestId']);
  });

  it('rechecks the full remote ref and refuses missing or newly held choices before creating', async () => {
    const host = new WorkFixture();
    let choices = [remote, branch('topic', { heldTaskName: 'Another task' })];
    host.on('GET', '/branches', ({ query }) => response(choices.filter(row => row.name.includes(query.get('query') ?? ''))));
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.click('task-options');
    await phone.click('choose-existing');
    await phone.wait('[aria-label^="Local branch topic"]:disabled');
    await phone.set('branch-search', remote.ref!);
    await phone.click('[aria-label="Remote branch origin/topic"]');
    choices = [branch('origin/topic')];
    await phone.click('start');
    await phone.until(() => phone.element.textContent?.includes('disappeared'));
    expect(host.writes('/tasks')).toHaveLength(0);
    choices = [{ ...remote, heldTaskName: 'Just started' }];
    await phone.click('start');
    await phone.until(() => phone.element.textContent?.includes('Just started'));
    expect(host.writes('/tasks')).toHaveLength(0);
    choices = [remote];
    host.on('GET', '/tasks/29/git', () => git(29));
    await phone.click('start');
    await phone.until(() => location.pathname === '/threads/29/119');
    expect(host.writes('/tasks')[0]?.body).toMatchObject({ mode: 'existing', branchName: remote.ref });
    expect(host.calls.filter(item => item.path === '/branches').at(-1)?.query.get('query')).toBe('origin/topic');
    expect(host.writes('/tasks')[0]?.body).not.toHaveProperty('baseRef');
  });

  it('saves an explicit branch and base as planned without sending a brief', async () => {
    const host = new WorkFixture();
    host.on('GET', '/branches', () => response([remote]));
    host.on('PATCH', '/tasks/29/stage', async () => {
      const row = await host.phone.fetch('/phone/preview-1/api/desktop-workspace/tasks/29', {
        headers: { 'X-Elevenex-Phone': '1' }, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      });
      return response({ ...await row.json(), stage: 'planned' });
    });
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.set('mode', 'plan');
    await phone.click('task-options');
    await phone.set('branch-name', 'invalid branch');
    expect(phone.find('start')?.matches(':disabled')).toBe(true);
    await phone.set('branch-name', 'draft/offline');
    await phone.click('choose-base');
    expect(phone.find('start')?.matches(':disabled')).toBe(true);
    await phone.click('[aria-label="Remote branch origin/topic"]');
    await phone.click('start');
    await phone.wait('resume-brief');
    expect(host.writes('/tasks')[0]?.body).toMatchObject({ branchName: 'draft/offline', baseRef: remote.ref, mode: 'new' });
    expect(host.writes('/tasks/29/stage')[0]?.body).toEqual({ stage: 'planned' });
    expect(host.phone.sent).toEqual([]);
    await phone.click('resume-brief');
    await phone.wait('brief');
    expect(phone.field('brief').value).toBe(note);
    expect(host.writes('/tasks')).toHaveLength(1);
  });

  it('checks a lost task receipt and a lost delivery without repeating either mutation', async () => {
    const host = new WorkFixture();
    let made: unknown;
    host.on('POST', '/tasks', async call => {
      made = await (await call.original()).json();
      return problem('Unknown', 502);
    });
    host.on('GET', '/task-requests', () => response({ task: made }));
    host.on('GET', '/tasks/29/git', () => git(29));
    host.on('POST', '/tasks/29/sessions/119/chat', async call => { await call.original(); return problem('Unknown', 502); });
    const phone = launch('/new?project=3', host);
    await phone.set('brief', note);
    await phone.click('start');
    await phone.until(() => phone.find('start')?.textContent?.includes('Check task'));
    await phone.tab('tools');
    await phone.tab('projects');
    await phone.click('start');
    await phone.wait('saved-task');
    expect(host.calls.find(call => call.path === '/task-requests')?.query.get('requestId')).toBe(host.writes('/tasks')[0]?.body['requestId']);
    expect(host.phone.sent).toEqual([]);
    await phone.click('start');
    await phone.until(() => phone.find('start')?.textContent?.includes('Send brief'));
    expect(host.phone.sent).toEqual([]);
    await phone.click('start');
    await phone.until(() => phone.find('start')?.textContent?.includes('Check delivery'));
    await phone.click('start');
    await phone.until(() => location.pathname === '/threads/29/119');
    expect(host.writes('/tasks')).toHaveLength(1);
    expect(host.phone.sent).toEqual([119]);
  });

  it('honors manual setup, blocks dirty work and uses the saved task after review', async () => {
    const host = new WorkFixture();
    let files = 2;
    host.on('GET', '/tasks/29/git', () => git(29, files));
    const phone = launch('/new?project=3', host);
    await phone.set('brief', note);
    await phone.click('task-options');
    await phone.click('manual');
    await phone.click('start');
    await phone.until(() => phone.find('start')?.textContent?.includes('Send brief'));
    expect(host.phone.sent).toEqual([]);
    await phone.click('start');
    await phone.until(() => phone.element.textContent?.includes('staged changes'));
    expect(host.phone.sent).toEqual([]);
    files = 0;
    await phone.click('start');
    await phone.click('start');
    await phone.until(() => location.pathname === '/threads/29/119');
    expect(host.writes('/tasks')).toHaveLength(1);
    expect(host.phone.sent).toEqual([119]);
  });

  it('handles setup finishing before the create reply and opens only the saved conversation', async () => {
    const host = new WorkFixture();
    host.on('POST', '/tasks', async call => response({ ...await (await call.original()).json(), state: 'preparing' }));
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.click('start');
    await phone.wait('ex-phone-chat textarea');
    expect(location.pathname).toBe('/threads/29/119');
    expect(host.writes('/tasks')).toHaveLength(1);
    expect(host.phone.sent).toEqual([119]);
  });

  it('asks for a fresh review when the branch changes after manual setup', async () => {
    const host = new WorkFixture();
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.click('task-options');
    await phone.click('manual');
    await phone.click('start');
    await phone.until(() => phone.find('start')?.textContent?.includes('Send brief'));
    host.on('GET', '/tasks/29', async call => response({ ...await (await call.original()).json(), branchName: 'moved' }));
    await phone.click('start');
    await phone.until(() => phone.element.textContent?.includes('branch changed'));
    expect(host.phone.sent).toEqual([]);
    expect(host.writes('/tasks')).toHaveLength(1);
  });

  it('unlocks a brief only after a definitive rejection and waits for a new send gesture', async () => {
    const host = new WorkFixture(), chat = '/tasks/29/sessions/119/chat';
    host.on('GET', '/tasks/29/git', () => git(29));
    let status: 'pending' | 'failed' = 'pending';
    host.on('POST', chat, ({ body }) => {
      if (host.writes(chat).length > 1) return;
      const deliveryId = String(body['deliveryId']);
      host.on('GET', chat + '/delivery/' + deliveryId, () => response({ taskId: 29, sessionId: 119, deliveryId, status }));
      return problem('Unknown', 502);
    });
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.click('start');
    await phone.until(() => phone.find('start')?.textContent?.includes('Check delivery'));
    await phone.click('start');
    await phone.until(() => phone.element.textContent?.includes('still processing'));
    expect(phone.field('brief').disabled).toBe(true);
    expect(host.writes(chat)).toHaveLength(1);
    status = 'failed';
    await phone.click('start');
    await phone.until(() => phone.element.textContent?.includes('rejected this brief'));
    await phone.set('brief', 'A revised request');
    await phone.click('start');
    expect(host.writes(chat)).toHaveLength(1);
    await phone.click('start');
    await phone.wait('ex-phone-chat textarea');
    expect(host.writes('/tasks')).toHaveLength(1);
    expect(host.writes(chat)[0]?.body['deliveryId']).not.toBe(host.writes(chat)[1]?.body['deliveryId']);
    expect(host.phone.sent).toEqual([119]);
  });

  for (const legacy of [false, true]) {
    it('validates ' + (legacy ? 'legacy' : 'optional') + ' lead limits before creating and opens the exact lead', async () => {
      const host = new WorkFixture();
      host.on('GET', '/leads', () => response({ items: [], more: false, ...(legacy ? {} : { started: {} }) }));
      host.on('GET', '/tasks/29/git', () => git(29));
      const phone = launch('/new?mode=lead&project=3', host);
      await phone.set('brief', note);
      await phone.click('team-options');
      await phone.wait('parallel');
      expect(phone.field('parallel').value).toBe(legacy ? '3' : '');
      expect(phone.field('assignments').value).toBe(legacy ? '24' : '');
      await phone.set('parallel', legacy ? '13' : '65');
      expect(phone.find('start')?.matches(':disabled')).toBe(true);
      expect(host.writes('/tasks')).toHaveLength(0);
      await phone.set('parallel', legacy ? '5' : '');
      await phone.click('integrate');
      await phone.click('start');
      await phone.wait('ex-phone-chat textarea');
      expect(location.pathname).toBe('/desk/threads/29/119');
      expect(host.writes('/leads')[0]?.body).toMatchObject({
        task: 29, revision: 0, command: { action: 'start', session: 119, brief: note,
          limits: { parallel: legacy ? 5 : null, assignments: legacy ? 24 : null, integrate: false } },
      });
      expect(host.phone.sent).toEqual([]);
    });
  }

  it('applies a saved preset on the new session before the initial prompt', async () => {
    const host = new WorkFixture();
    const withPreset = async (original: () => Promise<Response>) => {
      const page = await (await original()).json();
      return response({ ...page, state: { ...page.state, providerLocked: false, presets: [{
        id: 'testing', name: 'Thorough', provider: 'codex', providerLabel: 'Codex', model: 'test-model',
        modelLabel: 'Testing', reasoning: 'high', fast: false,
      }] } });
    };
    host.on('GET', '/tasks/11/sessions/101/chat', call => withPreset(call.original));
    host.on('GET', '/tasks/29/sessions/119/chat', call => withPreset(call.original));
    host.on('POST', '/tasks/29/sessions/119/chat', call => call.body['type'] === 'preset' ? accepted() : undefined);
    const phone = launch('/new?project=1', host);
    await phone.set('brief', note);
    await phone.click('agent-options');
    await phone.set('agent', 'preset-testing');
    await phone.click('start');
    await phone.until(() => location.pathname === '/threads/29/119');
    const writes = host.writes('/tasks/29/sessions/119/chat');
    expect(writes.map(item => item.body['type'])).toEqual(['preset', 'send']);
    expect(writes[0]?.body).toMatchObject({ id: 'testing', expectedProvider: 'codex', expectedMix: { revision: '0'.repeat(64) } });
  });

  for (const team of [false, true]) {
    it('requires a new choice if the ' + (team ? 'builder' : 'agent') + ' preset changes without changing id', async () => {
      const host = new WorkFixture();
      const withPreset = async (original: () => Promise<Response>, model: string) => {
        const page = await (await original()).json();
        return response({ ...page, state: { ...page.state, providerLocked: false, presets: [{
          id: 'testing', name: 'Thorough', provider: 'codex', providerLabel: 'Codex', model,
          modelLabel: model, reasoning: 'high', fast: false,
        }] } });
      };
      host.on('GET', '/tasks/11/sessions/101/chat', call => withPreset(call.original, 'old-model'));
      host.on('GET', '/tasks/29/sessions/119/chat', call => withPreset(call.original, 'new-model'));
      host.on('GET', '/tasks/29/git', () => git(29));
      const phone = launch('/new?project=1', host);
      await phone.set('brief', note);
      if (team) await phone.set('mode', 'lead');
      await phone.click(team ? 'team-options' : 'agent-options');
      await phone.set(team ? 'role-builder' : 'agent', team ? 'testing' : 'preset-testing');
      await phone.click('start');
      await phone.until(() => phone.element.textContent?.includes('preset changed'));
      expect(host.writes('/tasks')).toHaveLength(1);
      expect(host.writes('/leads')).toEqual([]);
      expect(host.writes('/tasks/29/sessions/119/chat')).toEqual([]);
      expect(phone.field('brief').value).toBe(note);
      await phone.set(team ? 'role-builder' : 'agent', '');
      await phone.click('start');
      await phone.click('start');
      await phone.wait('ex-phone-chat textarea');
      expect(host.writes('/tasks')).toHaveLength(1);
      expect(host.writes('/leads')).toHaveLength(team ? 1 : 0);
      expect(host.phone.sent).toEqual(team ? [] : [119]);
    });
  }
});
