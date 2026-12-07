import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { LeadActivityComponent } from './lead-activity.component';
import type { LeadActivityUpdate, WakeEvent } from './activity.models';

const agent = { harness: 'claude', mark: 'C', label: 'Claude' };
const event = (id: string, kind: WakeEvent['kind'], report?: string): WakeEvent => ({
  id, kind, task: { taskId: 't', title: 'E2E checkout tests' }, sessionId: 's', agent, summary: `Summary ${id}`, report, at: 0,
});
const updates: readonly LeadActivityUpdate[] = [
  { id: 'u1', events: [event('e1', 'asked')], answer: 'Answered: use the staging card.', actions: ['answered'], at: 0 },
  { id: 'u2', events: [event('e2', 'reported', 'All **14** tests pass.')], answer: 'Started Coupons.', actions: ['started'], at: 60_000 },
  { id: 'u3', events: [event('e3', 'asked')], answer: 'Answered again.', actions: ['answered'], at: 120_000 },
];

describe('LeadActivity', () => {
  let fixture: ComponentFixture<LeadActivityComponent>;
  const host = (): HTMLElement => fixture.nativeElement as HTMLElement;
  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [LeadActivityComponent] }).compileComponents();
    fixture = TestBed.createComponent(LeadActivityComponent);
    fixture.componentRef.setInput('updates', updates);
    fixture.componentRef.setInput('now', 300_000);
    fixture.detectChanges();
  });

  it('collapses silent updates into one counted line', () => {
    const line = host().querySelector<HTMLButtonElement>('.line')!;
    expect(line.textContent?.replace(/\s+/g, ' ').replace(/ ?· ?/g, ' · ')).toContain('3 updates · Answered 2 · Started 1 · last 3m ago');
    expect(line.getAttribute('aria-expanded')).toBe('false');
    expect(line.getAttribute('aria-label')).toBe('3 updates the lead handled, Answered 2, Started 1, last 3m ago');
    expect(host().querySelector('.updates')?.hasAttribute('inert')).toBe(true);
  });

  it('opens in place onto each update and its answer, and reports open on demand', () => {
    host().querySelector<HTMLButtonElement>('.line')!.click();
    fixture.detectChanges();
    expect(host().querySelector('.updates')?.hasAttribute('inert')).toBe(false);
    expect([...host().querySelectorAll('.answer')].map(answer => answer.textContent)).toEqual(['Answered: use the staging card.', 'Started Coupons.', 'Answered again.']);
    const rows = [...host().querySelectorAll<HTMLButtonElement>('ex-lead-wake .row')];
    expect(rows[0]?.disabled).toBe(true);
    rows[1]!.click();
    fixture.detectChanges();
    expect(rows[1]?.getAttribute('aria-expanded')).toBe('true');
    const opened: WakeEvent[] = [];
    fixture.componentInstance.openSession.subscribe(item => opened.push(item));
    [...host().querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('Open session'))!.click();
    expect(opened[0]?.id).toBe('e2');
  });
});
