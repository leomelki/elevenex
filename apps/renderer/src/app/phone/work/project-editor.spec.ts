import { afterEach, describe, expect, it } from 'vitest';
import { WorkFixture, accepted, problem, projectDetail, projectsPage, repository, response } from '../../../../preview/phone/work/work-fixture';
import { deferredReply, launch, resetPhone } from '../../../../preview/phone/work/work-test';

const folder = { name: 'code', path: '/code', git: null, dir: true };
const docs = { name: 'Docs', path: '/code/Docs', git: 'main', dir: true };
const tools = { name: 'Tools', path: '/code/Tools', git: null, dir: true };
const repos = [repository(3, 'Slate')];

function projectHost() {
  const host = new WorkFixture();
  host.on('GET', '/folders', ({ query }) => response(query.get('query') === '~/' ? [folder] : [docs, tools]));
  host.on('GET', '/projects/name-availability', ({ query }) => response({ available: query.get('name') !== 'Taken' }));
  return host;
}

describe('phone project management', () => {
  afterEach(resetPhone);

  it('preserves the requested lead mode when Desk starts on an empty machine', async () => {
    const host = projectHost();
    const project = { id: 1, name: 'Docs', agentInstructions: null };
    const detail = () => response(projectDetail(project, repository(1, 'Docs')));
    let created = false;
    host.on('GET', '/projects', () => projectsPage(created ? [project] : []));
    host.on('GET', '/projects/1', detail);
    host.on('POST', '/projects', () => { created = true; return detail(); });
    const phone = launch('/new?mode=lead', host);
    await phone.click('browse-0');
    await phone.click('[aria-label="Choose repository Docs"]');
    await phone.click('save-project');
    await phone.wait('brief');
    expect(phone.field('mode').value).toBe('lead');
    expect(location.search).toBe('?mode=lead&project=1');
    expect(host.writes('/leads')).toEqual([]);
    expect(host.writes('/tasks')).toEqual([]);
  });

  it('creates a first project from selected machine folders, then opens a scoped task conversation', async () => {
    const host = projectHost();
    const first = { id: 1, name: 'Pocket', agentInstructions: null, appearance: { hue: 'rust' } } as const;
    let created = false;
    const saved = () => response(projectDetail(first, repository(1, 'Docs'), repository(1, 'Tools', 4)));
    host.on('GET', '/projects', () => projectsPage(created ? [first] : []));
    host.on('GET', '/projects/1', saved);
    host.on('POST', '/projects', () => { created = true; return saved(); });
    const phone = launch('/projects', host);
    await phone.click('add-project');
    await phone.click('browse-0');
    await phone.click('[aria-label="Choose repository Docs"]');
    expect(phone.field('project-name').value).toBe('Docs');
    await phone.click('add-repository');
    await phone.click('[aria-label="Choose folder Tools"]');
    expect(phone.element.textContent).toContain('Files stay uncommitted');
    await phone.set('project-name', 'Taken');
    await phone.until(() => phone.element.textContent?.includes('already uses'));
    expect(phone.find('save-project')?.matches(':disabled')).toBe(true);
    await phone.set('project-name', 'Pocket');
    await phone.click('appearance');
    await phone.click('hue-rust');
    await phone.tab('desk');
    await phone.tab('projects');
    await phone.wait('project-name');
    expect(phone.field('project-name').value).toBe('Pocket');
    expect(host.writes('/projects')).toHaveLength(0);
    await phone.click('save-project');
    await phone.wait('brief');
    expect(location.search).toBe('?project=1');
    expect(host.writes('/projects')[0]?.body).toMatchObject({
      name: 'Pocket', appearance: { hue: 'rust' }, path: '/code/Docs', additionalPaths: ['/code/Tools'],
      repositorySetup: [{ path: '/code/Docs' }, { path: '/code/Tools', initialize: true }],
    });
    await phone.set('brief', 'Explain how to get started');
    await phone.click('start');
    await phone.wait('ex-phone-chat textarea');
    expect(host.writes('/tasks')[0]?.body['repoId']).toBe(1);
    expect(host.phone.sent).toEqual([119]);
  });

  it('keeps unsaved settings on refusal and adds a repository only after a separate choice', async () => {
    const host = projectHost();
    let fail = true;
    const updated = { id: 3, name: 'Field notes', agentInstructions: 'Use examples.' };
    host.on('PATCH', '/projects/3', () => fail ? problem('Name changed on the computer.') : response(projectDetail(updated, ...repos)));
    host.on('POST', '/projects/3/repositories', () => response(projectDetail(updated, ...repos, repository(3, 'Docs', 6))));
    const phone = launch('/projects/3/settings', host);
    await phone.set('project-name', updated.name);
    await phone.click('instructions');
    await phone.set('project-instructions', updated.agentInstructions);
    await phone.click('save-project');
    await phone.until(() => phone.element.textContent?.includes('Name changed'));
    expect(phone.field('project-name').value).toBe(updated.name);
    expect(phone.field('project-instructions').value).toBe(updated.agentInstructions);
    fail = false;
    await phone.click('save-project');
    await phone.until(() => phone.element.textContent?.includes('Project saved.'));
    expect(host.writes('/projects/3')[1]?.body).toEqual({ name: updated.name, agentInstructions: updated.agentInstructions });
    await phone.click('add-repository');
    await phone.click('browse-0');
    await phone.click('[aria-label="Choose repository Docs"]');
    expect(host.writes('/projects/3/repositories')).toHaveLength(0);
    await phone.click('link-repository');
    await phone.until(() => phone.element.textContent?.includes('Repository added.'));
    expect(host.writes('/projects/3/repositories')[0]?.body).toEqual({ path: docs.path });
    expect(phone.element.textContent).toContain(docs.path);
  });

  it('rejects late folder results and never translates a remote address to a clone request', async () => {
    const host = projectHost();
    const old = deferredReply();
    host.on('GET', '/folders', ({ query }) => query.get('query') === '~/' ? old.promise : response([docs]));
    const phone = launch('/projects', host);
    await phone.click('add-project');
    await phone.until(() => host.calls.some(call => call.path === '/folders'));
    await phone.set('folder', '/code/');
    await phone.wait('[aria-label="Choose repository Docs"]');
    old.resolve(response([folder]));
    await phone.app.whenStable();
    expect(phone.find('[aria-label="Browse code"]')).toBeNull();
    await phone.set('folder', 'https://example.invalid/repository.git');
    expect(phone.find('pick-0')).toBeNull();
    expect(phone.find('save-project')?.matches(':disabled')).toBe(true);
    expect(host.calls.filter(call => call.path === '/folders').map(call => call.query.get('query'))).toEqual(['~/', '/code/']);
    expect(host.writes('/projects')).toEqual([]);
  });

  it('requires the named project for deletion, supports cancellation and refuses to stop a team', async () => {
    const host = projectHost();
    const phone = launch('/projects/1/settings', host);
    await phone.click('delete-project');
    expect(phone.find('confirm-project')?.matches(':disabled')).toBe(true);
    await phone.set('confirm-name', 'Wrong');
    expect(phone.find('confirm-project')?.matches(':disabled')).toBe(true);
    await phone.click('cancel');
    expect(host.writes('/projects/1/delete')).toEqual([]);
    await phone.click('delete-project');
    await phone.set('confirm-name', 'Atlas');
    await phone.click('confirm-project');
    await phone.until(() => phone.element.textContent?.includes('team work on Desk'));
    expect(host.writes('/projects/1/delete')).toEqual([]);
  });

  it('keeps archive and restore tied to the selected project id', async () => {
    const host = projectHost();
    host.on('POST', '/projects/3/archive', accepted);
    host.on('POST', '/projects/3/restore', accepted);
    const phone = launch('/projects/3/settings', host);
    await phone.click('archive-project');
    expect(host.writes('/projects/3/archive')).toEqual([]);
    await phone.click('confirm-project');
    await phone.click('restore-3');
    await phone.until(() => location.pathname === '/projects/3');
    expect(host.writes('/projects/3/archive')).toHaveLength(1);
    expect(host.writes('/projects/3/restore')).toHaveLength(1);
  });

  it('recovers a created project beyond page one by name and every folder, with no second create', async () => {
    const host = projectHost();
    const old = { id: 2, name: 'Existing', agentInstructions: null };
    const saved = { id: 91, name: 'Docs', agentInstructions: null };
    let created = false;
    host.on('GET', '/projects/name-availability', () => response({ available: !created }));
    host.on('GET', '/projects', ({ query }) => query.get('cursor') === 'further' ?
      projectsPage([saved], true) : projectsPage([old], false, 'further'));
    host.on('GET', '/projects/91', () => response(projectDetail(saved, repository(91, 'Docs'))));
    host.on('POST', '/projects', () => { created = true; return problem('Unknown', 502); });
    const phone = launch('/projects', host);
    await phone.click('add-project');
    await phone.click('browse-0');
    await phone.click('[aria-label="Choose repository Docs"]');
    await phone.click('save-project');
    await phone.click('check-project');
    await phone.until(() => phone.find('check-project')?.textContent?.includes('Check next'));
    await phone.click('check-project');
    await phone.wait('brief');
    expect(location.search).toBe('?project=91');
    expect(host.writes('/projects')).toHaveLength(1);
    expect(host.writes('/tasks')).toEqual([]);
  });

  it('reconciles an unconfirmed restore using a pinned project window', async () => {
    const host = projectHost();
    host.on('POST', '/projects/3/archive', accepted);
    host.on('POST', '/projects/3/restore', () => problem('Unknown', 502));
    host.on('GET', '/projects', ({ query }) => projectsPage(query.get('project') === '3' ?
      [{ id: 3, name: 'Slate', agentInstructions: null }] : [{ id: 1, name: 'Atlas', agentInstructions: null }]));
    const phone = launch('/projects/3/settings', host);
    await phone.click('archive-project');
    await phone.click('confirm-project');
    await phone.click('restore-3');
    await phone.click('check-restore');
    await phone.until(() => location.pathname === '/projects/3');
    expect(host.writes('/projects/3/restore')).toHaveLength(1);
    expect(host.calls.some(call => call.path === '/projects' && call.query.get('project') === '3')).toBe(true);
  });

  it('requires a new confirmation after the project has changed elsewhere', async () => {
    const host = projectHost();
    const phone = launch('/projects/3/settings', host);
    await phone.click('delete-project');
    await phone.set('confirm-name', 'Slate');
    host.on('GET', '/projects/3', () => response(projectDetail({ id: 3, name: 'Slate 2', agentInstructions: null }, ...repos)));
    await phone.click('confirm-project');
    await phone.until(() => phone.element.textContent?.includes('project changed'));
    expect(host.writes('/projects/3/delete')).toEqual([]);
    expect(phone.find('confirm-project')).toBeNull();
  });

  it('does not imply an archive was sent when the ownership check failed', async () => {
    const host = projectHost();
    const phone = launch('/projects/3/settings', host);
    await phone.click('archive-project');
    host.on('GET', '/leads', () => problem('Ownership could not be checked', 502));
    await phone.click('confirm-project');
    await phone.wait('[role=alert]');
    expect(host.writes('/projects/3/archive')).toEqual([]);
    expect(phone.find('check-project')).toBeNull();
    expect(phone.find('confirm-project')).not.toBeNull();
  });
});
