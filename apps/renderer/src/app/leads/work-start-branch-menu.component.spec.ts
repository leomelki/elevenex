import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BranchInfo } from '../tasks';
import { WorkStartBranchMenuComponent } from './work-start-branch-menu.component';

@Component({
  imports: [WorkStartBranchMenuComponent],
  template: `
    <ex-work-start-branch-menu [branch]="branch()" [existing]="existing()" base="main" [query]="query()" [results]="results()"
      [loading]="loading()" [error]="error()" [disabled]="disabled()"
      (opened)="log.push('opened')" (closed)="log.push('closed')" (searched)="log.push('search:' + $event)"
      (existingChosen)="existing.set($event.name); log.push('existing:' + $event.name)" (newChosen)="existing.set(null); log.push('new')" />`,
})
class HostComponent {
  readonly branch = signal('make-retries-safe');
  readonly existing = signal<string | null>(null);
  readonly query = signal('');
  readonly results = signal<readonly BranchInfo[]>([{ name: 'main', isDefault: true }, { name: 'feat/held', task: 'Other task' }, { name: 'feat/free' }]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly disabled = signal(false);
  readonly log: string[] = [];
}

describe('WorkStartBranchMenu', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined })));
  afterEach(() => { vi.unstubAllGlobals(); document.querySelectorAll('.cdk-overlay-container').forEach(node => node.replaceChildren()); });

  function open() {
    const fixture = TestBed.createComponent(HostComponent);
    document.body.append(fixture.nativeElement);
    fixture.detectChanges();
    const trigger = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.trigger')!;
    trigger.click(); fixture.detectChanges();
    const dialog = () => document.querySelector<HTMLElement>('.picker[role="dialog"]');
    const options = () => Array.from(dialog()?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
    const key = (name: string) => { dialog()!.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); fixture.detectChanges(); };
    return { fixture, trigger, dialog, options, key, host: fixture.componentInstance };
  }

  it('anchors a labelled dialog to the toolbar trigger and asks the owner for a fresh search', () => {
    const { trigger, dialog, options, host, fixture } = open();
    expect(trigger.getAttribute('aria-label')).toBe('Branch: make-retries-safe from main. Change');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(dialog()?.getAttribute('aria-label')).toBe('Branch for the new task');
    expect(host.log).toEqual(['opened']);
    expect(options().map(option => option.textContent?.replace(/\s+/g, ' ').trim())[0]).toContain('make-retries-safe');
    expect(options().find(option => option.textContent?.includes('feat/held'))?.disabled).toBe(true);
    fixture.nativeElement.remove();
  });

  it('chooses with the keyboard, skipping held branches, and returns focus to the trigger', () => {
    const { trigger, dialog, key, host, fixture } = open();
    key('ArrowDown'); key('ArrowDown');
    key('Enter');
    expect(host.log).toContain('existing:feat/free');
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-label')).toBe('Branch: feat/free, existing branch. Change');
    fixture.nativeElement.remove();
  });

  it('always offers a new branch to undo an existing choice, even when the draft names none', () => {
    const { fixture, host, options, dialog } = open();
    host.existing.set('feat/free'); host.branch.set(''); fixture.detectChanges();
    options()[0]!.click(); fixture.detectChanges();
    expect(host.log).toContain('new');
    expect(dialog()).toBeNull();
    fixture.nativeElement.remove();
  });

  it('hides stale results while searching, and offers Retry after a failure', () => {
    const { fixture, host, options, dialog, key, trigger } = open();
    host.query.set('feat'); host.loading.set(true); fixture.detectChanges();
    expect(options()).toHaveLength(0);
    expect(dialog()?.querySelector('[role="status"]')?.textContent).toContain('Searching');
    host.loading.set(false); host.error.set('Branches could not be loaded.'); fixture.detectChanges();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('could not be loaded');
    dialog()!.querySelector<HTMLButtonElement>('.link')!.click();
    expect(host.log).toContain('search:feat');
    key('Escape');
    expect(dialog()).toBeNull();
    expect(host.log).toContain('closed');
    expect(document.activeElement).toBe(trigger);
    fixture.nativeElement.remove();
  });
});
