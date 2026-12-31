import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { workspaceSession, workspaceTask } from '../../testing/samples';
import { PhoneConnection } from '../host/phone-connection';
import { PhoneDevice } from '../host/phone-device';
import { orderThreads } from '../threads/thread-directory';
import { PhoneNavigation } from './phone-navigation';
import { parseRoute, routePath, type PhoneRoute } from './phone-route';

const lease = { machineId: 'desk', name: 'Mac', scope: { id: 'opaque-lease', environment: { kind: 'local' as const } } };
function open(path = '/', machine = lease) {
  history.replaceState(null, '', path);
  const device = new PhoneDevice(machine, () => localStorage);
  TestBed.configureTestingModule({ providers: [
    PhoneNavigation, { provide: PhoneDevice, useValue: device }, { provide: PhoneConnection, useValue: { machine: () => machine } },
  ] });
  return TestBed.inject(PhoneNavigation);
}

describe('phone place identity and restoration', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    history.replaceState(null, '', '/');
    localStorage.clear();
  });

  it('round-trips exact links without dropping the resource on an invalid target', () => {
    const targets: PhoneRoute[] = [
      { screen: 'thread', taskId: 7, sessionId: 5, desk: true },
      { screen: 'thread', taskId: 7, sessionId: 5 },
      { screen: 'task', taskId: 71 },
      { screen: 'project', projectId: 82 },
      { screen: 'lead', taskId: 2, sessionId: 6, question: 'choice-3' },
      { screen: 'new', projectId: 22, mode: 'lead' },
      { screen: 'files', taskId: 13, path: 'src/文 space #100%.ts', line: 42, column: 8 },
      { screen: 'changes', taskId: 14, path: 'src/main.ts', comparison: 'branch', revision: 'a'.repeat(64) },
      { screen: 'terminal', taskId: 15, runId: crypto.randomUUID() },
      { screen: 'browser', taskId: 16, tabId: 'preview-1' },
      { screen: 'apps', taskId: 17, runId: crypto.randomUUID() },
      { screen: 'artefacts', taskId: 18, id: 'guide', revision: 3, part: 'test', page: 'docs/index.html' },
    ];
    for (const route of targets) expect(parseRoute(routePath(route))).toEqual(route);
    for (const invalid of ['/threads/1', '/threads/-2/7', '/threads/01/4', '/threads/1/9007199254740992',
      '/tools/4/files?path=..%2Fout', '/tools/4/files?path=x&path=y', '/tools/4/terminal?runId=..%2F..',
      '/tools/4/changes?revision=newest', '/tools/4/artefacts?revision=2', '/tools/4/artefacts?id=.%2Fx',
      '/tools/7/browser?tabId=1&token=secret', '/tools/7/apps?runId=other', '/tools/7/files?line=42',
      '/tools/7/terminal?runId=..', '//foreign/threads/2/5', '/tools/1/git/more', '/missing']) {
      expect(parseRoute(invalid)).toBeNull();
    }
  });

  it('keeps the working thread and tool while another project interrupts Desk, with tab reselect returning home', () => {
    const nav = open();
    nav.select('threads');
    nav.remember(nav.key(), { top: 624, focus: 'thread-503' });
    nav.thread({ taskId: 12, sessionId: 503 });
    nav.open({ screen: 'changes', taskId: 12, path: 'src/read.ts', revision: 'b'.repeat(64) });
    nav.select('desk');
    nav.thread({ taskId: 77, sessionId: 94 }, 'desk');
    expect(nav.tab()).toBe('desk');
    nav.select('threads');
    expect(nav.route()).toEqual({ screen: 'thread', taskId: 12, sessionId: 503 });
    nav.select('tools');
    expect(nav.route()).toMatchObject({ taskId: 12, screen: 'changes', path: 'src/read.ts' });
    nav.select('threads');
    nav.select('threads');
    expect(nav.route()).toEqual({ screen: 'threads' });
    expect(nav.position(nav.key())).toEqual({ top: 624, focus: 'thread-503' });
    nav.thread({ taskId: 81, sessionId: 17 });
    nav.select('tools');
    expect(nav.route()).toEqual({ screen: 'tools', taskId: 81 });
    nav.select('desk');
    expect(nav.route()).toMatchObject({ screen: 'thread', desk: true, sessionId: 94 });
  });

  it('restores a deep link and browser Back without destroying newer state in the other tabs', async () => {
    const nav = open('/threads/8/12');
    expect(nav.route()).toMatchObject({ screen: 'thread', taskId: 8, sessionId: 12 });
    nav.select('projects');
    nav.open({ screen: 'project', projectId: 7 });
    nav.select('threads');
    nav.thread({ taskId: 8, sessionId: 13 });
    const pop = () => new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
    const first = pop();
    history.back();
    await first;
    expect(nav.route()).toMatchObject({ sessionId: 12 });
    expect(nav.motion()).toBe('back');
    const next = pop();
    history.forward();
    await next;
    expect(nav.route()).toMatchObject({ sessionId: 13 });
    nav.select('projects');
    expect(nav.route()).toMatchObject({ screen: 'project', projectId: 7 });
  });

  it('persists bounded recent places and stacks by machine, never by document scope', () => {
    const nav = open();
    for (let id = 1; id <= 24; id++) nav.thread({ taskId: id, sessionId: id * 3 });
    expect(nav.recent()).toHaveLength(12);
    expect(JSON.stringify(localStorage)).not.toContain('opaque-lease');
    TestBed.resetTestingModule();
    expect(open('/', { ...lease, scope: { ...lease.scope, id: 'replacement' } }).route()).toMatchObject({ sessionId: 72 });
    TestBed.resetTestingModule();
    expect(open('/', { ...lease, machineId: 'other' }).route()).toEqual({ screen: 'desk' });
  });

  it('can return to a directly linked session from tools and resets the current visit on revocation', () => {
    const nav = open('/threads/11/301');
    nav.tools(11);
    for (let i = 0; i < 16; i++) nav.open({ screen: 'files', taskId: 11, path: 'file-' + i });
    expect(nav.recent().every(route => route.screen === 'files')).toBe(true);
    expect(nav.lastThread(11)).toEqual({ screen: 'thread', taskId: 11, sessionId: 301 });
    nav.open({ screen: 'machine' });
    expect(nav.forget()).toBe(true);
    expect(location.pathname).toBe('/');
    expect(history.state?.phone).toBeUndefined();
    TestBed.resetTestingModule();
    expect(localStorage.length).toBe(0);
    expect(open().route()).toEqual({ screen: 'desk' });
  });

  it('keeps row order stable across newer activity, appending only new sessions', () => {
    const row = (id: number, minute: number) => ({
      task: workspaceTask(17), project: { name: 'Atlas' },
      session: workspaceSession(id, 17, { updatedAt: new Date(minute * 60000).toISOString() }),
    });
    const first = orderThreads([row(1, 1), row(2, 2)], []);
    expect(first.map(item => item.session.id)).toEqual([2, 1]);
    expect(orderThreads([row(1, 6), row(2, 2), row(3, 10)], first).map(item => item.session.id)).toEqual([2, 1, 3]);
  });
});
