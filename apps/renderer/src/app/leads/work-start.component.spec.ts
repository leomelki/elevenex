import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkStartComponent } from './work-start.component';
import { workStartLabel, type LeadAutonomy, type WorkMode } from './lead.models';

@Component({
  imports: [WorkStartComponent],
  template: `
    <ex-work-start [(mode)]="mode" [(autonomy)]="autonomy" [project]="{ name: 'Payments API', hue: 'ocean' }" repo="web"
      branch="feat/retries" [crew]="{ harness: 'claude', mark: 'CC', label: 'Claude Code · Sonnet' }" [suggestLead]="true"
      [examples]="['One', 'Two', 'Three', 'Four']" [error]="error()">
      <textarea aria-label="Draft" [value]="draft()"></textarea>
    </ex-work-start>`,
})
class HostComponent {
  readonly mode = signal<WorkMode>('task');
  readonly autonomy = signal<LeadAutonomy>('auto');
  readonly draft = signal('Make checkout retries safe');
  readonly error = signal<string | null>(null);
}

describe('WorkStart', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined })));
  afterEach(() => vi.unstubAllGlobals());

  it('switches mode without replacing the projected draft, and shows only the active mode’s controls', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const draft = root.querySelector('textarea')!;
    expect(root.querySelector('.where')?.textContent).toContain('feat/retries');
    expect(root.querySelector('ex-dropdown')).toBeNull();
    const folds = () => Array.from(root.querySelectorAll('ex-work-start ex-fold'), fold => fold.classList.contains('open'));
    expect(folds()).toEqual([false, true, false]);

    const lead = Array.from(root.querySelectorAll<HTMLButtonElement>('ex-segmented button')).find(button => button.textContent?.includes('Lead'))!;
    lead.click(); fixture.detectChanges();
    expect(fixture.componentInstance.mode()).toBe('lead');
    expect(root.querySelector('textarea')).toBe(draft);
    expect(root.querySelector('.where')?.textContent).toContain('main · read only');
    expect(root.querySelector('.where')?.textContent).toContain('Claude Code · Sonnet');
    expect(root.querySelector('ex-dropdown')?.textContent).toContain('Auto');
    expect(folds()).toEqual([false, false, true]);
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
