import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskOutline } from '../task.models';
import { TaskListComponent } from './task-list.component';

const tasks: readonly TaskOutline[] = [
  {
    id: 'first',
    title: 'First task',
    stage: 'active',
    sessions: [
      { id: 'one', title: 'Earlier running', status: 'running' },
      { id: 'two', title: 'Later question', status: 'attention' },
      { id: 'three', title: 'Finished work', status: 'done' },
    ],
  },
  {
    id: 'second',
    title: 'Second task',
    stage: 'waiting',
    sessions: [{ id: 'four', title: 'Failure', status: 'failed' }],
  },
];
describe('task outline ownership', () => {
  beforeEach(async () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    await TestBed.configureTestingModule({
      imports: [TaskListComponent],
    }).compileComponents();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it('retains a local row through confirmation while enabling only durable session actions', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    const starting: TaskOutline = { id: 'task', title: 'Task', sessions: [{ id: 'local', renderId: 'local', local: true, title: 'New session', status: 'queued' }] };
    fixture.componentRef.setInput('tasks', [starting]); fixture.componentRef.setInput('selected', 'local');
    fixture.componentRef.setInput('allowArchive', true); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const row = root.querySelector('ex-session-row')!;
    const button = row.querySelector<HTMLButtonElement>('.select')!;
    expect(button.draggable).toBe(false); expect(row.querySelector('.archive')).toBeNull();
    fixture.componentRef.setInput('tasks', [{ ...starting, sessions: [{ id: '42', renderId: 'local', title: 'Explore the task', status: 'queued' }] }]);
    fixture.componentRef.setInput('selected', '42'); fixture.detectChanges();
    expect(root.querySelector('ex-session-row')).toBe(row);
    expect(button.getAttribute('aria-current')).toBe('true'); expect(button.draggable).toBe(true);
    expect(row.querySelector('.archive')).not.toBeNull();
    const selected = vi.fn(); fixture.componentInstance.selectSession.subscribe(selected); button.click();
    expect(selected).toHaveBeenCalledWith({ taskId: 'task', sessionId: '42' });
  });

  it('shows a workspace that is not ready in place of session counts, then settles to them', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    const setup: TaskOutline = { ...tasks[0]!, workspace: { tone: 'working', label: 'Setting up', description: 'Setting up workspace · checking out the branch' } };
    fixture.componentRef.setInput('tasks', [setup]); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const signal = root.querySelector<HTMLElement>('[data-task-id="first"] ex-task-signal')!;
    const visible = () => Array.from(signal.querySelectorAll(':scope > span:not(.hidden)'), span => span.className.split(' ')[0]);
    expect(visible()).toEqual(['workspace']);
    expect(signal.textContent).toContain('Setting up');
    expect(signal.title).toBe('Setting up workspace · checking out the branch');
    expect(signal.querySelector('.ask')?.getAttribute('aria-hidden')).toBe('true');

    fixture.componentRef.setInput('tasks', [{ ...setup, workspace: { tone: 'attention', label: 'Needs setup', description: 'Setup stopped.' } }]); fixture.detectChanges();
    expect(signal.querySelector('.workspace')?.classList).toContain('attention');
    fixture.componentRef.setInput('tasks', [tasks[0]!]); fixture.detectChanges();
    expect(root.querySelector('[data-task-id="first"] ex-task-signal')).toBe(signal);
    expect(visible()).toEqual(['ask']);
    expect(signal.querySelector('.workspace')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('forwards deletion of an unstarted session to its owning task and disables it during mutations', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    const session = { id: 'unused', title: 'Unused', status: 'queued' as const, canDelete: true };
    fixture.componentRef.setInput('tasks', [{ ...tasks[0]!, sessions: [session] }]);
    fixture.componentRef.setInput('allowArchive', true);
    const deleted = vi.fn(), archived = vi.fn();
    fixture.componentInstance.deleteRequested.subscribe(deleted);
    fixture.componentInstance.archiveRequested.subscribe(archived);
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('[aria-label="Delete Unused"]') as HTMLButtonElement).click();
    expect(deleted).toHaveBeenCalledWith({taskId:tasks[0]!.id,session});
    expect(archived).not.toHaveBeenCalled();
    fixture.componentRef.setInput('disabled', true); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[aria-label="Delete Unused"]')).toBeNull();
  });

  it('suppresses task and sub-task creation controls while disabled', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', [{ ...tasks[0]!, subtasks: [{ id: 'child', title: 'Child', sessions: [] }] }]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[aria-label="New session in this sub-task"]')).not.toBeNull();
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[aria-label="New session in this task"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[aria-label="New session in this sub-task"]')).toBeNull();
  });

  it('keeps populated outlines and header creation actions unchanged across task selection', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', tasks);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const outlines = [...root.querySelectorAll('[data-task-id] .tree')];
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-task-id] header .add button')];
    const rows = outlines.map(outline => [...outline.querySelectorAll('ex-fold')]);
    const add = vi.fn();
    fixture.componentInstance.addSession.subscribe(add);
    for (const selected of ['one', 'four', null, 'three']) {
      fixture.componentRef.setInput('selected', selected);
      fixture.detectChanges();
      expect([...root.querySelectorAll('[data-task-id] header .add button')]).toEqual(buttons);
      expect(outlines.map(outline => [...outline.querySelectorAll('ex-fold')])).toEqual(rows);
      expect(outlines.every(outline => !outline.textContent?.includes('New session'))).toBe(true);
    }
    buttons[1]!.click();
    expect(add).toHaveBeenCalledWith('second');
  });

  it('introduces creation with a labeled empty-task action, independent of selection', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    const empty: TaskOutline = { id: 'empty', title: 'Empty task', sessions: [] };
    fixture.componentRef.setInput('tasks', [tasks[0]!, empty]);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const action = root.querySelector<HTMLButtonElement>('[data-task-id="empty"] .empty-session')!;
    const visibleAction = () => {
      const button = root.querySelector('[data-task-id="empty"] .empty-session');
      return !!button && !button.closest('[inert]');
    };
    const add = vi.fn();
    fixture.componentInstance.addSession.subscribe(add);
    expect(action.textContent).toContain('New session');
    expect(action.closest('[inert]')).toBeNull();
    fixture.componentRef.setInput('selected', 'one');
    fixture.detectChanges();
    expect(root.querySelector('[data-task-id="empty"] .empty-session')).toBe(action);
    expect(action.closest('[inert]')).toBeNull();
    action.click();
    expect(add).toHaveBeenCalledWith('empty');
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    expect(visibleAction()).toBe(false);
    fixture.componentRef.setInput('disabled', false);
    fixture.componentRef.setInput('tasks', [tasks[0]!, { ...empty, canAddSession: false }]);
    fixture.detectChanges();
    expect(visibleAction()).toBe(false);
    fixture.componentRef.setInput('tasks', [tasks[0]!, { ...empty, moreSessions: true }]);
    fixture.detectChanges();
    expect(visibleAction()).toBe(false);
  });

  it('keeps completed sessions visible in normal order and exposes selection intents', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', tasks);
    const selected = vi.fn();
    fixture.componentInstance.selectSession.subscribe(selected);
    fixture.detectChanges();
    const first = fixture.nativeElement.querySelector('[data-task-id="first"]');
    expect(first.textContent).not.toContain('1 finished');
    const rows = first.querySelectorAll('ex-session-row');
    expect(rows[0]?.textContent).toContain('Earlier running');
    expect(rows[1]?.textContent).toContain('Later question');
    expect(rows[2]?.closest('ex-fold')?.getAttribute('aria-hidden')).toBe(
      'false',
    );
    rows[1]?.querySelector('button')?.click();
    expect(selected).toHaveBeenCalledWith({
      taskId: 'first',
      sessionId: 'two',
    });
  });
  it('keeps task DOM identity through stage changes and filtering', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', tasks);
    fixture.detectChanges();
    const first = fixture.nativeElement.querySelector('[data-task-id="first"]');
    fixture.componentRef.setInput('tasks', [
      { ...tasks[0]!, stage: 'waiting' },
      tasks[1]!,
    ]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-task-id="first"]')).toBe(
      first,
    );
    fixture.componentRef.setInput('filter', 'done');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-task-id="first"]')).toBe(
      first,
    );
    expect(first.querySelector('ex-session-row').textContent).toContain(
      'Finished work',
    );
    fixture.componentRef.setInput('filter', null);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-task-id="first"]')).toBe(
      first,
    );
    fixture.destroy();
  });
  it.each([false, true])('keeps manually collapsed tasks closed through stage changes (reduced motion: %s)', (reduced) => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: reduced, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.nativeElement.style.setProperty('--dur-glide', '340ms');
    fixture.componentRef.setInput('tasks', tasks);
    fixture.detectChanges();
    const first = fixture.nativeElement.querySelector('[data-task-id="first"]') as HTMLElement;
    const second = fixture.nativeElement.querySelector('[data-task-id="second"]') as HTMLElement;
    const toggle = first.querySelector('header button') as HTMLButtonElement;
    toggle.click();
    (second.querySelector('header button') as HTMLButtonElement).click();
    fixture.detectChanges();
    const assertClosed = () => {
      for (const article of [first, second]) {
        expect(article.querySelector('header button')?.getAttribute('aria-expanded')).toBe('false');
        expect(article.querySelector(':scope > ex-fold')?.hasAttribute('inert')).toBe(true);
      }
    };
    assertClosed();
    for (const stages of [['waiting', 'active'], ['active', 'waiting']] as const) {
      fixture.componentRef.setInput('tasks', tasks.map((task, index) => ({ ...task, stage: stages[index]! })));
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-task-id="first"]')).toBe(first);
      expect(fixture.nativeElement.querySelector('[data-task-id="second"]')).toBe(second);
      assertClosed();
      vi.advanceTimersByTime(170);
      fixture.detectChanges();
      assertClosed();
      vi.advanceTimersByTime(500);
      fixture.detectChanges();
      assertClosed();
    }
    fixture.destroy();
  });

  it('keeps open tasks in supplied order and never folds them because of stage changes', () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.nativeElement.style.setProperty('--dur-glide', '340ms');
    const planned: TaskOutline = { id: 'planned', title: 'Planned task', stage: 'planned', sessions: [] };
    fixture.componentRef.setInput('tasks', [tasks[1]!, planned, tasks[0]!]);
    fixture.detectChanges();
    const toggle = fixture.nativeElement.querySelector('[data-task-id="first"] header button') as HTMLButtonElement;
    const order = () => [...fixture.nativeElement.querySelectorAll('[data-task-id]')].map((task: HTMLElement) => task.dataset['taskId']);
    expect(order()).toEqual(['second', 'planned', 'first']);
    expect([...fixture.nativeElement.querySelectorAll('h3')].map((heading: HTMLElement) => heading.textContent?.replace(/\d/g, '').trim())).toEqual(['Needs you', 'Tasks']);
    fixture.componentRef.setInput('tasks', [tasks[1]!, planned, { ...tasks[0]!, stage: 'waiting' }]);
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    vi.advanceTimersByTime(170);
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    vi.advanceTimersByTime(170);
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(order()).toEqual(['second', 'planned', 'first']);
    fixture.destroy();
  });

  it('offers attention shortcuts with task context, including failures and open subtasks only', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', [
      ...tasks,
      { id: 'nested', title: 'Parent task', project: { name: 'Project' }, sessions: [], subtasks: [
        { id: 'open', title: 'Child branch', sessions: [{ id: 'question', title: 'Child question', status: 'attention' }] },
        { id: 'merged', title: 'Merged branch', merged: true, sessions: [{ id: 'old', title: 'Old question', status: 'attention' }] },
      ] },
      { id: 'closed', title: 'Closed task', stage: 'closed', sessions: [{ id: 'archived', title: 'Archived question', status: 'attention' }] },
    ]);
    fixture.detectChanges();
    const shortcuts = fixture.nativeElement.querySelectorAll('ex-session-row button.with-context');
    expect(shortcuts).toHaveLength(3);
    expect([...shortcuts].map((row: HTMLElement) => row.querySelector('.title')?.textContent)).toEqual(['Later question', 'Failure', 'Child question']);
    expect(shortcuts[2].textContent).toContain('Project · Parent task › Child branch');
    expect(shortcuts[1].classList.contains('failed')).toBe(true);
    const selected = vi.fn();
    fixture.componentInstance.selectSession.subscribe(selected);
    shortcuts[2].click();
    expect(selected).toHaveBeenCalledWith({ taskId: 'nested', sessionId: 'question' });
    fixture.componentRef.setInput('showProjects', false);
    fixture.detectChanges();
    expect(shortcuts[2].querySelector('.context')?.textContent).toBe('Parent task › Child branch');
  });

  it('bounds the attention area to three shortcuts and lets people reveal the rest', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    const task: TaskOutline = { id: 'many', title: 'Many questions', sessions: Array.from({ length: 5 }, (_, index) => ({ id: `question-${index}`, title: `Question ${index}`, status: 'attention' })) };
    fixture.componentRef.setInput('tasks', [task]);
    fixture.detectChanges();
    const visible = () => [...fixture.nativeElement.querySelectorAll('button.with-context')].filter((button: HTMLElement) => !button.closest('[inert]'));
    const more = fixture.nativeElement.querySelector('button.more') as HTMLButtonElement;
    expect(visible()).toHaveLength(3);
    expect(more.textContent).toContain('Show 2 more');
    fixture.componentRef.setInput('tasks', [{ ...task, sessions: [...task.sessions].reverse() }]);
    fixture.detectChanges();
    expect(visible().map((button: HTMLElement) => button.querySelector('.title')?.textContent)).toEqual(['Question 0', 'Question 1', 'Question 2']);
    more.click();
    fixture.detectChanges();
    expect(visible()).toHaveLength(5);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    more.click();
    fixture.detectChanges();
    expect(visible()).toHaveLength(3);
    expect(more.getAttribute('aria-expanded')).toBe('false');
  });

  it('leaves the Needs you area to an owner that renders a combined one', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', tasks);
    fixture.componentRef.setInput('attentionShortcuts', false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('button.with-context')).toHaveLength(0);
    expect(fixture.nativeElement.querySelector('[data-task-id="first"]')?.querySelectorAll('ex-session-row')).toHaveLength(3);
  });

  it('removes resolved shortcuts without moving the canonical sessions and hides shortcuts under a filter', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', tasks);
    fixture.detectChanges();
    const first = fixture.nativeElement.querySelector('[data-task-id="first"]') as HTMLElement;
    const session = first.querySelectorAll('ex-session-row')[1];
    fixture.componentRef.setInput('tasks', [{ ...tasks[0]!, sessions: tasks[0]!.sessions.map(row => row.id === 'two' ? { ...row, status: 'running' } : row) }, tasks[1]!]);
    fixture.detectChanges();
    expect(first.querySelectorAll('ex-session-row')[1]).toBe(session);
    expect(fixture.nativeElement.querySelectorAll('button.with-context')).toHaveLength(1);
    fixture.componentRef.setInput('filter', 'attention');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('button.with-context')).toHaveLength(0);
    expect(fixture.nativeElement.querySelector('[data-task-id="second"]')?.closest('[inert]')).toBeNull();
    fixture.componentRef.setInput('filter', 'review');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('p.empty')?.closest('[inert]')).toBeNull();
  });

  it('reveals a selected shortcut inside a manually folded task and subtask', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', [{ id: 'parent', title: 'Parent', collapsed: true, sessions: [], subtasks: [{ id: 'child', title: 'Child', sessions: [{ id: 'question', title: 'Question', status: 'attention' }] }] }]);
    fixture.detectChanges();
    const parentToggle = fixture.nativeElement.querySelector('[data-task-id="parent"] header button') as HTMLButtonElement;
    expect(parentToggle.getAttribute('aria-expanded')).toBe('false');
    parentToggle.click();
    fixture.detectChanges();
    const childToggle = fixture.nativeElement.querySelector('[data-subtask-id="child"] button') as HTMLButtonElement;
    childToggle.click();
    parentToggle.click();
    fixture.detectChanges();
    fixture.componentRef.setInput('selected', 'question');
    fixture.detectChanges();
    const canonical = fixture.nativeElement.querySelector('[data-subtask-id="child"] [aria-current="true"]') as HTMLElement;
    expect(canonical).not.toBeNull();
    expect(canonical.closest('[inert]')).toBeNull();
    expect(parentToggle.getAttribute('aria-expanded')).toBe('true');
    expect(childToggle.getAttribute('aria-expanded')).toBe('true');
    childToggle.click();
    parentToggle.click();
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('button.with-context') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(canonical.closest('[inert]')).toBeNull();
    expect(parentToggle.getAttribute('aria-expanded')).toBe('true');
    expect(childToggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('includes failed sessions under Needs you and reveals the selected finished session', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', tasks);
    fixture.componentRef.setInput('filter', 'attention');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Failure');
    fixture.componentRef.setInput('filter', null);
    fixture.componentRef.setInput('selected', 'three');
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('[aria-current="true"]');
    expect(row?.textContent).toContain('Finished work');
    expect(row?.closest('ex-fold')?.getAttribute('aria-hidden')).toBe('false');
  });

  it('makes an exiting task inert and revives its component and local fold state when it returns', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', tasks);
    fixture.detectChanges();
    const first = fixture.nativeElement.querySelector('[data-task-id="first"]') as HTMLElement;
    const toggle = first.querySelector('header button') as HTMLButtonElement;
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fixture.componentRef.setInput('tasks', [tasks[1]!]);
    fixture.detectChanges();
    expect(first.isConnected).toBe(true);
    expect(first.closest('ex-fold')?.hasAttribute('inert')).toBe(true);
    expect(first.closest('ex-fold')?.getAttribute('aria-hidden')).toBe('true');

    fixture.componentRef.setInput('tasks', [{ ...tasks[0]!, title: 'Returned task' }, tasks[1]!]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-task-id="first"]')).toBe(first);
    expect(first.textContent).toContain('Returned task');
    expect(first.closest('ex-fold')?.hasAttribute('inert')).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fixture.destroy();
  });

  it('reveals the empty state and retires Closed without exposing its hidden control after removing all tasks', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const fixture = TestBed.createComponent(TaskListComponent);
    fixture.componentRef.setInput('tasks', [tasks[0]!, { ...tasks[1]!, stage: 'closed' }]);
    fixture.detectChanges();
    const closed = fixture.nativeElement.querySelector('button.closed') as HTMLButtonElement;
    const empty = fixture.nativeElement.querySelector('p.empty') as HTMLElement;
    const requested = vi.fn();
    fixture.componentInstance.closedRequested.subscribe(requested);
    closed.click();
    expect(requested).toHaveBeenCalledOnce();
    expect(closed.closest('[inert]')).toBeNull();
    expect(empty.closest('[inert]')).not.toBeNull();

    fixture.componentRef.setInput('tasks', []);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('p.empty')).toBe(empty);
    expect(empty.textContent).toContain('Your tasks will appear here.');
    expect(empty.closest('[inert]')).toBeNull();
    expect(closed.closest('[inert]')).not.toBeNull();
    const exiting = fixture.nativeElement.querySelector('[data-task-id="first"]') as HTMLElement;
    expect(exiting.closest('[inert]')).not.toBeNull();
    fixture.destroy();
  });

  it('keeps an unselected completed session in place and keyboard accessible', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    const task: TaskOutline = { id: 'task', title: 'Work', sessions: [
      { id: 'first', title: 'First session', status: 'running' },
      { id: 'second', title: 'Second session', status: 'running' },
      { id: 'third', title: 'Third session', status: 'queued' },
    ] };
    fixture.componentRef.setInput('tasks', [task]);
    fixture.componentRef.setInput('selected', 'third');
    fixture.detectChanges();
    const rows = [...fixture.nativeElement.querySelectorAll('ex-session-row')];
    fixture.componentRef.setInput('tasks', [{ ...task, sessions: task.sessions.map(session => session.id === 'second' ? { ...session, status: 'done' } : session) }]);
    fixture.detectChanges();
    expect([...fixture.nativeElement.querySelectorAll('ex-session-row')]).toEqual(rows);
    expect(rows.map(row => row.textContent?.trim())).toEqual(['First session', 'Second session', 'Third session']);
    expect(rows[1]?.closest('[inert]')).toBeNull();
    expect(rows[1]?.querySelector('button')?.tabIndex).toBe(0);
  });

  it('preserves a selected session when it finishes, including IDs that resemble summary rows', () => {
    const fixture = TestBed.createComponent(TaskListComponent);
    const task: TaskOutline = {
      id: 'task', title: 'Session identity', stage: 'active',
      sessions: [{ id: 'finished-count', title: 'Selected work', status: 'running' }, { id: 'already-done', title: 'Earlier work', status: 'done' }],
    };
    fixture.componentRef.setInput('tasks', [task]);
    fixture.componentRef.setInput('selected', 'finished-count');
    fixture.detectChanges();
    const selected = fixture.nativeElement.querySelector('[aria-current="true"]') as HTMLButtonElement;
    const row = selected.closest('ex-session-row');
    expect(fixture.nativeElement.querySelectorAll('ex-session-row')).toHaveLength(2);

    fixture.componentRef.setInput('tasks', [{ ...task, sessions: task.sessions.map(session => ({ ...session, status: 'done' })) }]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[aria-current="true"]')).toBe(selected);
    expect(selected.closest('ex-session-row')).toBe(row);
    expect(selected.closest('[inert]')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('ex-session-row')).toHaveLength(2);
    expect(fixture.nativeElement.textContent).not.toContain('2 finished');
    const activated = vi.fn();
    fixture.componentInstance.selectSession.subscribe(activated);
    selected.click();
    expect(activated).toHaveBeenCalledWith({ taskId: 'task', sessionId: 'finished-count' });
  });
});
