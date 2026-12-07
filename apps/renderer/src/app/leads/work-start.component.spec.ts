import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkStartComponent } from './work-start.component';
import { workStartLabel, type WorkMode } from './lead.models';

@Component({
  imports: [WorkStartComponent],
  template: `
    <ex-work-start [(mode)]="mode" [project]="{ name: 'Payments API', hue: 'ocean' }" [suggestLead]="true"
      [examples]="['One', 'Two', 'Three', 'Four']" [error]="error()" [notice]="notice()" [busy]="busy()" (retry)="retries = retries + 1">
      <textarea aria-label="Draft" [value]="draft()"></textarea>
    </ex-work-start>`,
})
class HostComponent {
  readonly mode = signal<WorkMode>('task');
  readonly draft = signal('Make checkout retries safe');
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly busy = signal(false);
  retries = 0;
}

describe('WorkStart', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined })));
  afterEach(() => vi.unstubAllGlobals());

  it('switches mode without replacing the projected draft and leaves configuration to the composer', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const draft = root.querySelector('textarea')!;
    // No bespoke chip row: where the work runs is configured in the composer's own toolbar.
    expect(root.querySelector('.where')).toBeNull();
    const folds = () => Array.from(root.querySelectorAll('ex-work-start ex-fold'), fold => fold.classList.contains('open'));
    expect(folds()).toEqual([false, false, true, false]);

    const lead = Array.from(root.querySelectorAll<HTMLButtonElement>('ex-segmented button')).find(button => button.textContent?.includes('Lead'))!;
    lead.click(); fixture.detectChanges();
    expect(fixture.componentInstance.mode()).toBe('lead');
    expect(root.querySelector('textarea')).toBe(draft);
    expect(folds()).toEqual([false, false, false, true]);
    expect(root.querySelectorAll('.examples li')).toHaveLength(3);
    expect(root.querySelector('.line.task')?.getAttribute('aria-hidden')).toBe('true');
    expect(workStartLabel('lead')).toBe('Start lead');
  });

  it('offers the lead from a several-task draft without switching by itself, and shows a start error with Retry', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(fixture.componentInstance.mode()).toBe('task');
    root.querySelector<HTMLButtonElement>('.hint .link')!.click(); fixture.detectChanges();
    expect(fixture.componentInstance.mode()).toBe('lead');
    fixture.componentInstance.error.set('Engine offline'); fixture.detectChanges();
    const error = root.querySelector('.error')!;
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('Couldn\'t start lead: Engine offline');
    error.querySelector<HTMLButtonElement>('.link')!.click();
    expect(fixture.componentInstance.retries).toBe(1);
    fixture.componentInstance.busy.set(true); fixture.detectChanges();
    expect(error.querySelector<HTMLButtonElement>('.link')!.disabled).toBe(true);
  });

  it('explains why Start is unavailable, and lets a start error take its place', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.notice.set('Choose a project to start work.');
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const notice = root.querySelector('.notice')!;
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('Choose a project');
    fixture.componentInstance.error.set('Engine offline'); fixture.detectChanges();
    expect(notice.closest('ex-fold')?.classList.contains('open')).toBe(false);
  });

  it('returns focus from Retry to the draft when the error clears', async () => {
    const fixture = TestBed.createComponent(HostComponent);
    document.body.append(fixture.nativeElement);
    fixture.componentInstance.error.set('Engine offline'); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const retry = root.querySelector<HTMLButtonElement>('.error .link')!;
    retry.focus();
    fixture.componentInstance.error.set(null); fixture.detectChanges();
    await fixture.whenStable();
    expect(document.activeElement).toBe(root.querySelector('textarea'));
    fixture.nativeElement.remove();
  });
});
