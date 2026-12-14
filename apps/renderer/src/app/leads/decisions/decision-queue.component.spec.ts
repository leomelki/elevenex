import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionQueueComponent, QUEUE_SETTLE_MS } from './decision-queue.component';
import type { Decision, DecisionSummary } from './decision.models';
import { mergeNeedsYou, type NeedsYouItem } from './needs-you';

const lead = { id: 'lead-1', title: 'Checkout revamp', project: { name: 'Payments', hue: 'ocean' as const } };
const summary = (id: string, since: number): DecisionSummary => ({
  id, kind: 'question', lead, question: `Question ${id}?`, since, version: 1,
  source: { taskId: 'task-1', sessionId: `session-${id}`, title: 'Remove v1 coupons' },
});
const full = (item: DecisionSummary): Decision => ({
  ...item, brief: null, blocks: 1, state: 'open',
  options: [{ id: 'a', label: 'Option A' }, { id: 'b', label: 'Option B', suggested: true }],
});

const items: readonly NeedsYouItem[] = mergeNeedsYou({
  decisions: [summary('d1', 1), summary('d2', 3)],
  attention: [{ key: 'attention:task-9:s9', taskId: 'task-9', session: { id: 's9', title: 'Pick a palette?', status: 'attention' }, context: 'Web · Theme' }],
  attentionSince: new Map([['attention:task-9:s9', 2]]),
  stuck: [{ lead: { id: 'lead-2', title: 'Search' }, since: 4, reason: 'delivery', pendingUpdates: 2 }],
}, 10);

describe('DecisionQueue', () => {
  let fixture: ComponentFixture<DecisionQueueComponent>;
  let changes: (string | null)[];
  const host = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const set = (name: string, value: unknown): void => { fixture.componentRef.setInput(name, value); fixture.detectChanges(); };
  const press = (key: string): void => {
    (document.activeElement && host().contains(document.activeElement) ? document.activeElement : host())
      .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    fixture.detectChanges();
  };
  const button = (text: string): HTMLButtonElement =>
    [...host().querySelectorAll('button')].find(candidate => candidate.textContent?.includes(text))!;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [DecisionQueueComponent] }).compileComponents();
    fixture = TestBed.createComponent(DecisionQueueComponent);
    document.body.appendChild(fixture.nativeElement);
    changes = [];
    fixture.componentInstance.currentChange.subscribe(key => changes.push(key));
    set('items', items);
    set('currentKey', 'decision:d1');
    set('decision', full(summary('d1', 1)));
  });
  afterEach(() => { fixture.nativeElement.remove(); vi.useRealTimers(); });

  it('walks every item in sidebar order with J and K', () => {
    expect(host().querySelector('h2')?.textContent).toContain('1 of 4');
    expect(host().querySelector('ex-decision-card')).toBeTruthy();
    press('j');
    expect(changes).toEqual(['attention:task-9:s9']);
    set('currentKey', 'attention:task-9:s9');
    expect(host().querySelector('h2')?.textContent).toContain('2 of 4');
    press('k');
    expect(changes.at(-1)).toBe('decision:d1');
  });

  it('waits for the exact off-page question and keeps a withdrawn target in place', () => {
    vi.useFakeTimers();
    set('decision', null);
    set('decisionLoading', true);
    set('currentKey', 'decision:later');
    fixture.componentInstance.focusCurrent();
    expect(host().textContent).toContain('Loading decision');
    const later = full(summary('later', 50));
    set('decision', later);
    set('decisionLoading', false);
    TestBed.tick();
    expect(document.activeElement?.textContent).toContain(later.question);
    expect(host().querySelector('input[data-option="a"]:disabled')).toBeNull();
    set('decision', { ...later, state: 'withdrawn', version: 2 });
    set('lifecycle', { phase: 'withdrawn', withdrawnReason: 'Task moved' });
    vi.advanceTimersByTime(QUEUE_SETTLE_MS * 2);
    expect(changes).toEqual([]);
    expect(host().textContent).toContain('Task moved');
    press('k');
    expect(changes).toEqual([items.at(-1)!.key]);
  });

  it('recovers a missing explicit target without claiming the queue is empty', () => {
    const retry = vi.fn();
    fixture.componentInstance.retryDecision.subscribe(retry);
    set('currentKey', 'decision:missing');
    set('decisionError', 'Unavailable');
    expect(host().querySelector('.empty, ex-decision-card')).toBeNull();
    button('Retry').click();
    expect(retry).toHaveBeenCalledWith('missing');
  });

  it('ignores J while typing in a field', () => {
    const field = host().querySelector<HTMLInputElement>('.custom-text')!;
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    expect(changes).toEqual([]);
  });

  it('falls back to Open session for your own session questions', () => {
    const opened: unknown[] = [];
    fixture.componentInstance.openSession.subscribe(target => opened.push(target));
    set('currentKey', 'attention:task-9:s9');
    expect(host().querySelector('h3')?.textContent).toContain('Pick a palette?');
    button('Open session').click();
    expect(opened).toEqual([{ taskId: 'task-9', sessionId: 's9' }]);
    host().querySelector<HTMLElement>('h3')!.focus();
    press('Enter');
    expect(opened).toHaveLength(2);
  });

  it('offers Retry delivery for a stuck lead', () => {
    const retried: string[] = [];
    fixture.componentInstance.retryLead.subscribe(id => retried.push(id));
    set('currentKey', 'stuck:lead-2');
    expect(host().textContent).toContain("Updates can't reach Search");
    button('Retry delivery').click();
    expect(retried).toEqual(['lead-2']);
  });

  it('shows loading and a retryable load error for the current decision', () => {
    const retried: string[] = [];
    fixture.componentInstance.retryDecision.subscribe(id => retried.push(id));
    set('decision', null);
    set('decisionLoading', true);
    expect(host().querySelector('[aria-busy="true"]')).toBeTruthy();
    set('decisionLoading', false);
    set('decisionError', 'Timed out.');
    button('Retry').click();
    expect(retried).toEqual(['d1']);
  });

  it('keeps the settled card after it leaves the list, then moves on to the next item', () => {
    vi.useFakeTimers();
    set('lifecycle', { phase: 'sent', answer: { label: 'Option A', delegated: false, remember: false } });
    set('items', items.filter(item => item.key !== 'decision:d1'));
    expect(host().querySelector('.settled-line')?.textContent).toContain('You chose Option A');
    expect(changes).toEqual([]);
    vi.advanceTimersByTime(QUEUE_SETTLE_MS);
    fixture.detectChanges();
    expect(changes).toEqual(['attention:task-9:s9']);
    expect(host().querySelector('[role="status"][aria-live]')?.textContent).toContain('1 of 3: Pick a palette?');
  });

  it('does not navigate or move focus when a background decision settles', () => {
    vi.useFakeTimers();
    set('active', false);
    fixture.componentInstance.focusCurrent();
    set('lifecycle', { phase: 'withdrawn', withdrawnReason: 'Task moved' });
    set('items', items.slice(1));
    vi.advanceTimersByTime(QUEUE_SETTLE_MS * 2);
    expect(changes).toEqual([]);
    expect(host().contains(document.activeElement)).toBe(false);
    set('active', true);
    vi.advanceTimersByTime(QUEUE_SETTLE_MS);
    expect(changes).toEqual(['attention:task-9:s9']);
  });

  it('advances from the last item when the answered decision leaves the list as the store settles it', () => {
    vi.useFakeTimers();
    const lastDecision = items.find(item => item.key === 'decision:d2')!;
    const reordered = [items.find(item => item.key === 'attention:task-9:s9')!, lastDecision];
    set('items', reordered);
    set('currentKey', 'decision:d2');
    set('decision', full(summary('d2', 3)));
    set('lifecycle', { phase: 'saving' });
    set('lifecycle', { phase: 'sent', answer: { label: 'Option A', delegated: false, remember: false } });
    set('items', reordered.slice(0, 1));
    expect(host().querySelector('h2')?.textContent).toContain('2 of 2');
    vi.advanceTimersByTime(QUEUE_SETTLE_MS);
    fixture.detectChanges();
    expect(changes).toEqual(['attention:task-9:s9']);
    set('currentKey', 'attention:task-9:s9');
    set('decision', null);
    set('lifecycle', null);
    TestBed.tick();
    expect(document.activeElement?.tagName).toBe('H3');
    expect(host().querySelector('h2')?.textContent).toContain('1 of 1');
  });

  it('keeps focus on the settled line instead of dropping it to the page', () => {
    host().querySelector<HTMLInputElement>('input[data-option="a"]')!.click();
    fixture.detectChanges();
    const send = [...host().querySelectorAll<HTMLButtonElement>('ex-decision-card footer button')].at(-1)!;
    send.focus();
    set('lifecycle', { phase: 'sent', answer: { label: 'Option A', delegated: false, remember: false } });
    TestBed.tick();
    expect(document.activeElement?.classList.contains('settled-line')).toBe(true);
  });

  it('focuses the current question when the owner opens the queue', () => {
    fixture.componentInstance.focusCurrent();
    expect(document.activeElement?.tagName).toBe('H3');
    expect(document.activeElement?.closest('ex-decision-card')).toBeTruthy();
    set('items', []);
    set('currentKey', null);
    fixture.componentInstance.focusCurrent();
    expect(document.activeElement?.closest('.empty')).toBeTruthy();
  });

  it('says nothing waits on you, with what is still running', () => {
    set('items', []);
    set('currentKey', null);
    set('runningSummary', '4 leads, 9 agents working');
    expect(host().querySelector('.empty')?.textContent).toContain('Nothing waiting on you');
    expect(host().querySelector('.empty')?.textContent).toContain('4 leads, 9 agents working');
  });
});
