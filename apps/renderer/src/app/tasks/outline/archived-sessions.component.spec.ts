import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskOutline, TaskSessionArchive } from '../task.models';
import { ArchivedSessionsComponent } from './archived-sessions.component';
import { TaskGroupComponent } from './task-group.component';

const archive: TaskSessionArchive = { sessions: [{ id: '1', title: 'Saved discussion', status: 'done' }], loading: false, loaded: true, more: true, earlier: false, error: null };
const task: TaskOutline = { id: 'task', title: 'Task', sessions: [] };
const archiveButton = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('header button[aria-label="Archived sessions"]')!;
describe('archived session disclosure', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined })));
  afterEach(() => vi.unstubAllGlobals());

  it('reveals a selected archive but allows manual collapse until another archive is selected', () => {
    const fixture = TestBed.createComponent(TaskGroupComponent);
    const sessions = [...archive.sessions, { id: '2', title: 'Another discussion', status: 'done' as const }];
    fixture.componentRef.setInput('task', { ...task, archive: { ...archive, sessions } });
    fixture.componentRef.setInput('selected', '1'); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const toggle = archiveButton(root);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    toggle.click(); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(root.querySelector('ex-session-row')!.closest('[inert]')).not.toBeNull();
    // A history refresh with the same selection must preserve the manual fold.
    fixture.componentRef.setInput('task', { ...task, archive: { ...archive, sessions: [...sessions] } }); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click(); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click(); fixture.detectChanges();
    fixture.componentRef.setInput('selected', '2'); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fixture.destroy();
  });

  it('opens a folded task from its header archive button and loads history on demand', () => {
    const fixture = TestBed.createComponent(TaskGroupComponent);
    const unloaded = { ...archive, sessions: [], loaded: false, more: false };
    fixture.componentRef.setInput('task', { ...task, collapsed: true, archive: unloaded });
    const requested = vi.fn();
    fixture.componentInstance.archivedSessionsRequested.subscribe(requested);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const toggle = archiveButton(root);
    const taskToggle = root.querySelector<HTMLButtonElement>('header .toggle')!;
    const panel = root.querySelector('ex-archived-sessions')!;
    expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.querySelector('[role="group"]')?.closest('[inert]')).not.toBeNull();
    expect(requested).not.toHaveBeenCalled();

    fixture.componentRef.setInput('archiveDisabled', true); fixture.detectChanges();
    expect(toggle.disabled).toBe(true);
    toggle.click();
    expect(requested).not.toHaveBeenCalled();
    fixture.componentRef.setInput('archiveDisabled', false); fixture.detectChanges();
    toggle.click(); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(taskToggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.querySelector('[role="group"]')?.closest('[inert]')).toBeNull();
    expect(requested).toHaveBeenCalledExactlyOnceWith('latest');

    fixture.componentRef.setInput('task', { ...task, archive });
    taskToggle.click(); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click(); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(requested).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('task', task); fixture.detectChanges();
    expect(archiveButton(root)).toBeNull();
  });

  it('keeps collapsed rows inert and forwards selection and restore separately', () => {
    const fixture = TestBed.createComponent(ArchivedSessionsComponent);
    fixture.componentRef.setInput('archive', archive); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const row = root.querySelector('ex-session-row')!;
    expect(row.closest('[inert]')).not.toBeNull();
    const selected = vi.fn(), restored = vi.fn(), requested = vi.fn();
    fixture.componentInstance.selectSession.subscribe(selected);
    fixture.componentInstance.restoreRequested.subscribe(restored);
    fixture.componentInstance.requested.subscribe(requested);
    fixture.componentRef.setInput('open', true); fixture.detectChanges();
    expect(row.closest('[inert]')).toBeNull();
    row.querySelector<HTMLButtonElement>('.select')!.click();
    expect(selected).toHaveBeenCalledWith('1');
    row.querySelector<HTMLButtonElement>('.restore')!.click();
    expect(restored).toHaveBeenCalledWith(archive.sessions[0]);
    expect(selected).toHaveBeenCalledTimes(1);
    const earlier = [...root.querySelectorAll('button')].find(button => button.textContent?.includes('Earlier archived'))!;
    earlier.click(); expect(requested).toHaveBeenCalledWith('earlier');
    fixture.componentRef.setInput('disabled', true); fixture.detectChanges();
    expect(row.querySelector('.restore')).toBeNull(); expect(earlier.disabled).toBe(true);
  });

  it('exposes loading, retry and empty states', () => {
    const fixture = TestBed.createComponent(ArchivedSessionsComponent);
    fixture.componentRef.setInput('archive', { ...archive, loaded: false, loading: true, sessions: [] });
    fixture.componentRef.setInput('open', true);
    const requested = vi.fn(); fixture.componentInstance.requested.subscribe(requested); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[role="status"]')?.textContent).toContain('Loading archived');
    fixture.componentRef.setInput('archive', { ...archive, error: 'Unavailable', sessions: [] }); fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Unavailable');
    [...root.querySelectorAll('button')].find(button => button.textContent?.includes('Retry'))!.click();
    expect(requested).toHaveBeenCalledExactlyOnceWith('latest');
    fixture.componentRef.setInput('archive', { ...archive, sessions: [] }); fixture.detectChanges();
    expect(root.textContent).toContain('No archived sessions.');
  });
});
