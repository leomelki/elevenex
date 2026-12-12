import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { LeadPlanComponent } from './lead-plan.component';
import type { LeadEntryView } from './lead.models';

const ENTRIES: readonly LeadEntryView[] = [
  { entryKey: 'retries', title: 'Idempotent retries', brief: 'One key per charge.', stage: 'working', taskId: 't1', execution: 'running' },
  { entryKey: 'coupons', title: 'Remove v1 coupons', stage: 'failed', taskId: 't2' },
  { entryKey: 'docs', title: 'Docs', stage: 'planned', after: ['retries', 'coupons'] },
  { entryKey: 'flaky', title: 'Fix flaky test', stage: 'working', taskId: 't4', origin: 'adopted' },
];

describe('LeadPlan', () => {
  it('asks to start the tasks that can run now while proposed', () => {
    const fixture = TestBed.createComponent(LeadPlanComponent);
    fixture.componentRef.setInput('entries', ENTRIES.slice(0, 3));
    fixture.componentRef.setInput('proposed', true);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const buttons = Array.from(root.querySelectorAll('header button'), button => button.textContent?.trim());
    expect(buttons).toEqual(['Change', 'Start 2 tasks']);
    expect(root.querySelectorAll('button.row')).toHaveLength(0);
    fixture.componentRef.setInput('starting', true); fixture.detectChanges();
    expect(root.querySelector<HTMLButtonElement>('header button[data-variant="primary"]')?.textContent?.trim()).toBe('Starting…');
  });

  it('discloses a past plan on demand without offering another Start', () => {
    const fixture = TestBed.createComponent(LeadPlanComponent);
    fixture.componentRef.setInput('entries', ENTRIES);
    fixture.componentRef.setInput('collapsible', true);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const toggle = root.querySelector<HTMLButtonElement>('.toggle')!;
    expect(toggle.textContent).toContain('4 tasks');
    expect(root.querySelector('ol')).toBeNull();
    toggle.click(); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelectorAll('li')).toHaveLength(4);
    expect(root.querySelector('header button')).toBeNull();
  });

  it('is a record once started: no live glyphs, dependencies by number, adopted copy, rows open tasks', () => {
    const fixture = TestBed.createComponent(LeadPlanComponent);
    fixture.componentRef.setInput('entries', ENTRIES);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('ex-status-glyph, ex-lead-signal')).toBeNull();
    expect(root.querySelector('header button')).toBeNull();
    expect(root.textContent).not.toContain('Failed');
    expect(root.querySelector('li:nth-child(3) .after')?.textContent).toBe('after 1 and 2');
    expect(root.querySelector('li:nth-child(4) .title')?.textContent).toContain('Given by you: Fix flaky test');
    const opened: string[] = [];
    fixture.componentInstance.openTask.subscribe(id => opened.push(id));
    root.querySelector<HTMLButtonElement>('li:nth-child(1) button.row')!.click();
    expect(opened).toEqual(['t1']);
    expect(root.querySelector('li:nth-child(3) button')).toBeNull();
  });
});
