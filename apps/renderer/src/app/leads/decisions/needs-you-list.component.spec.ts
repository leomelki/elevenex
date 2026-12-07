import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeedsYouListComponent } from './needs-you-list.component';
import { mergeNeedsYou, type NeedsYouItem } from './needs-you';

const lead = { id: 'lead-1', title: 'Checkout revamp', project: { name: 'Payments', hue: 'ocean' as const } };
const items: readonly NeedsYouItem[] = mergeNeedsYou({
  decisions: Array.from({ length: 4 }, (_, index) => ({
    id: `d${index}`, kind: 'question' as const, lead, question: `Question ${index}?`, since: index * 60_000, version: 1,
    source: { taskId: 't', sessionId: `s${index}`, title: 'Remove v1 coupons' },
  })),
  attention: [{ key: 'attention:task-9:s9', taskId: 'task-9', session: { id: 's9', title: 'Pick a palette?', status: 'attention' }, context: 'Web · Theme' }],
  attentionSince: new Map([['attention:task-9:s9', 30_000]]),
  stuck: [],
}, 10 * 60_000);

describe('NeedsYouList', () => {
  let fixture: ComponentFixture<NeedsYouListComponent>;
  const host = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const set = (name: string, value: unknown): void => { fixture.componentRef.setInput(name, value); fixture.detectChanges(); };

  beforeEach(async () => {
    // Reduced motion: rows apply at once, so removals are synchronous.
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }));
    await TestBed.configureTestingModule({ imports: [NeedsYouListComponent] }).compileComponents();
    fixture = TestBed.createComponent(NeedsYouListComponent);
    document.body.appendChild(fixture.nativeElement);
    set('now', 10 * 60_000);
    set('items', items);
  });
  afterEach(() => { fixture.nativeElement.remove(); vi.unstubAllGlobals(); });

  it('renders nothing when nothing waits', () => {
    set('items', []);
    expect(host().querySelector('section')).toBeNull();
  });

  it('shows oldest first, three at a time, with Show N more', () => {
    expect(host().querySelector('h3')?.textContent).toContain('Needs you');
    const keys = [...host().querySelectorAll('[data-needs-you-key]')].map(row => row.getAttribute('data-needs-you-key'));
    expect(keys.slice(0, 3)).toEqual(['decision:d0', 'attention:task-9:s9', 'decision:d1']);
    const more = host().querySelector<HTMLButtonElement>('.more')!;
    expect(more.textContent).toContain('Show 2 more');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    more.click();
    fixture.detectChanges();
    expect(more.textContent).toContain('Show fewer');
  });

  it('reveals a selected item past the cap in place', () => {
    set('selectedKey', 'decision:d3');
    expect(host().querySelector('.more')?.textContent).toContain('Show 1 more');
    expect(host().querySelector('[data-needs-you-key="decision:d3"] button')?.getAttribute('aria-current')).toBe('true');
  });

  it('names a decision row with its kind, lead, task and age, and emits the item', () => {
    const selected: NeedsYouItem[] = [];
    fixture.componentInstance.selected.subscribe(item => selected.push(item));
    const row = host().querySelector<HTMLButtonElement>('[data-needs-you-key="decision:d0"] button')!;
    expect(row.getAttribute('aria-label')).toBe('Decision: Question 0?. Checkout revamp · Remove v1 coupons. 10 minutes ago');
    expect(row.textContent).toContain('10m');
    row.click();
    expect(selected[0]?.key).toBe('decision:d0');
  });

  it('hands focus to the next row when the focused row folds out', () => {
    const row = host().querySelector<HTMLButtonElement>('[data-needs-you-key="decision:d0"] button')!;
    row.focus();
    expect(document.activeElement).toBe(row);
    set('items', items.filter(item => item.key !== 'decision:d0'));
    TestBed.tick();
    expect(document.activeElement?.closest('[data-needs-you-key]')?.getAttribute('data-needs-you-key')).toBe('attention:task-9:s9');
  });

  it('asks the owner to take focus when the last row folds out', () => {
    let exits = 0;
    fixture.componentInstance.focusExit.subscribe(() => exits++);
    set('items', items.slice(0, 1));
    host().querySelector<HTMLButtonElement>('[data-needs-you-key] button')!.focus();
    set('items', []);
    TestBed.tick();
    expect(exits).toBe(1);
  });
});
