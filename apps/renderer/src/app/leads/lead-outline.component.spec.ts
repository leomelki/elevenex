import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskOutline } from '../tasks/task.models';
import { LeadOutlineComponent } from './lead-outline.component';
import type { LeadEntryView, LeadRowView } from './lead.models';

const row = (id: string, patch: Partial<LeadRowView> = {}): LeadRowView => ({
  id, title: `Lead ${id}`, project: { name: 'Payments', hue: 'ocean' }, health: 'ok', goal: 'working', thinking: false,
  decisions: 0, working: 0, readyForReview: 0, unread: false, caption: `Caption ${id}`, ...patch,
});
const planned = (key: string, patch: Partial<LeadEntryView> = {}): LeadEntryView => ({ entryKey: key, title: `Entry ${key}`, stage: 'planned', ...patch });
const outline = (id: string): TaskOutline => ({ id, title: `Task ${id}`, sessions: [{ id: `${id}-s`, title: `Session of ${id}`, status: 'running' }] });

describe('LeadOutline', () => {
  let fixture: ComponentFixture<LeadOutlineComponent>;
  let root: HTMLElement;
  const set = (name: string, value: unknown) => { fixture.componentRef.setInput(name, value); fixture.detectChanges(); };
  const leadButtons = () => Array.from(root.querySelectorAll<HTMLButtonElement>('.lead-row .select'));

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
    await TestBed.configureTestingModule({ imports: [LeadOutlineComponent] }).compileComponents();
    fixture = TestBed.createComponent(LeadOutlineComponent);
    root = fixture.nativeElement as HTMLElement;
    document.body.append(root);
  });
  afterEach(() => { root.remove(); vi.unstubAllGlobals(); });

  it('shows one line per lead, caps at six and carries the hidden signal in “N more leads”', () => {
    const leads = Array.from({ length: 9 }, (_, index) => row(`${index}`, index === 7 ? { decisions: 2 } : index === 8 ? { working: 4 } : {}));
    set('leads', leads);
    expect(leadButtons().map(button => button.querySelector('.title')?.textContent?.trim())).toEqual(['Lead 0', 'Lead 1', 'Lead 2', 'Lead 3', 'Lead 4', 'Lead 5']);
    const more = root.querySelector<HTMLButtonElement>('[data-focus-key="more-leads"]')!;
    expect(more.getAttribute('aria-label')).toBe('Show 3 more leads, 2 need you, 4 working');
    more.click(); fixture.detectChanges();
    expect(leadButtons()).toHaveLength(9);
    expect(root.querySelector('[data-focus-key="more-leads"]')).toBeNull();
  });

  it('reveals a selected lead past the cap in place without reordering', () => {
    set('leads', Array.from({ length: 8 }, (_, index) => row(`${index}`)));
    set('selectedLead', '7');
    expect(leadButtons().map(button => button.dataset['focusKey'])).toEqual(['lead:0', 'lead:1', 'lead:2', 'lead:3', 'lead:4', 'lead:5', 'lead:7']);
    expect(leadButtons().at(-1)?.getAttribute('aria-current')).toBe('true');
  });

  it('opens the selected lead onto its caption and entries; started tasks are TaskGroups, planned entries light rows', () => {
    const lead = row('a', { entries: [
      { entryKey: 'one', title: 'Started', stage: 'working', taskId: 't1', execution: 'running' },
      planned('two', { after: ['one'], waitingOn: 'task' }),
      { entryKey: 'gone', title: 'Taken over', stage: 'released', taskId: 't9' },
    ] });
    set('tasks', new Map([['t1', outline('t1')], ['t9', outline('t9')]]));
    set('leads', [lead, row('b')]);
    const folds = () => Array.from(root.querySelectorAll<HTMLElement>('.lead > ex-fold'));
    expect(folds().map(fold => fold.classList.contains('open'))).toEqual([false, false]);
    set('selectedLead', 'a');
    expect(folds()[0]!.classList.contains('open')).toBe(true);
    // The caption sits inside the selected row's surface, under the title.
    const selected = root.querySelector<HTMLElement>('.lead-row.current')!;
    expect(selected.querySelector('.select[aria-current="true"] .caption')?.textContent).toContain('Caption a');
    expect(selected.closest('.lead')?.classList.contains('open')).toBe(true);
    const entries = folds()[0]!.querySelector('.entries')!;
    expect(entries.querySelectorAll('ex-task-group')).toHaveLength(1);
    expect(entries.querySelector('ex-task-group')?.textContent).toContain('Task t1');
    expect(entries.querySelector<HTMLElement>('.planned')?.getAttribute('aria-label')).toBe('Entry two, Planned, after Started');
    expect(entries.querySelector('.planned .trailing')?.textContent).toBe('waits for Started');
    expect(entries.textContent).not.toContain('Taken over');
  });

  it('opens a lead whose task session is selected, and lets an explicit fold win', () => {
    const lead = row('a', { entries: [{ entryKey: 'one', title: 'Started', stage: 'working', taskId: 't1' }] });
    set('tasks', new Map([['t1', outline('t1')]]));
    set('leads', [lead]);
    set('selectedSession', 't1-s');
    const fold = root.querySelector('.lead > ex-fold')!;
    expect(fold.classList.contains('open')).toBe(true);
    const changes: unknown[] = [];
    fixture.componentInstance.foldChange.subscribe(change => changes.push(change));
    root.querySelector<HTMLButtonElement>('.lead-row .fold')!.click();
    expect(changes).toEqual([{ leadId: 'a', open: false }]);
    set('folds', new Map([['a', false]]));
    expect(fold.classList.contains('open')).toBe(false);
  });

  it('folds lead task groups to one row unless they hold the selection', () => {
    const lead = row('a', { entries: [
      { entryKey: 'one', title: 'One', stage: 'working', taskId: 't1' },
      { entryKey: 'two', title: 'Two', stage: 'working', taskId: 't2' },
    ] });
    set('tasks', new Map([['t1', outline('t1')], ['t2', outline('t2')]]));
    set('leads', [lead]);
    set('selectedSession', 't2-s');
    const expanded = () => Array.from(root.querySelectorAll('ex-task-group header .toggle'), toggle => toggle.getAttribute('aria-expanded'));
    expect(expanded()).toEqual(['false', 'true']);
    const changes: unknown[] = [];
    fixture.componentInstance.taskCollapseChange.subscribe(change => changes.push(change));
    root.querySelector<HTMLButtonElement>('ex-task-group header .toggle')!.click(); fixture.detectChanges();
    expect(expanded()).toEqual(['true', 'true']);
    expect(changes).toEqual([{ taskId: 't1', collapsed: false }]);
    set('taskFolds', new Map([['t2', true]]));
    // An explicit fold wins over holding the selection; t1 keeps its earlier unfold.
    expect(expanded()).toEqual(['true', 'false']);
  });

  it('caps entries at five with a combined fold row, and folds finished entries into “N done”', () => {
    const entries: LeadEntryView[] = [
      ...Array.from({ length: 6 }, (_, index) => planned(`p${index}`)),
      { entryKey: 'q', title: 'Hidden quiet', stage: 'working', taskId: 'tq', execution: 'quiet' },
      { entryKey: 'm', title: 'Merged one', stage: 'merged', taskId: 'tm' },
    ];
    set('leads', [row('a', { entries })]);
    set('selectedLead', 'a');
    const list = root.querySelector('.entries')!;
    expect(list.querySelectorAll(':scope > li > .planned')).toHaveLength(5);
    const more = list.querySelector<HTMLButtonElement>('.entry-fold')!;
    expect(more.getAttribute('aria-label')).toBe('Show 2 more tasks of Lead a, 1 working');
    const done = list.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    expect(done.textContent).toContain('done');
    expect(done.getAttribute('aria-expanded')).toBe('false');
    more.click(); fixture.detectChanges();
    expect(list.querySelectorAll(':scope > li > .planned')).toHaveLength(7);
  });

  it('moves focus to the next lead when the focused lead row leaves', async () => {
    set('leads', [row('a'), row('b'), row('c')]);
    const first = leadButtons()[1]!;
    first.focus();
    expect(document.activeElement).toBe(first);
    set('leads', [row('a'), row('c')]);
    await fixture.whenStable();
    expect(document.activeElement?.getAttribute('data-focus-key')).toBe('lead:c');
  });

  it('names a lead row with its title, caption and dominant signal, and folds finished leads', () => {
    set('leads', [row('a', { decisions: 1, caption: '1 decision · 2 working' }), row('done', { goal: 'done' })]);
    expect(leadButtons()[0]!.getAttribute('aria-label')).toBe('Lead a, 1 decision · 2 working, 1 decision waiting');
    const done = root.querySelector<HTMLButtonElement>('[data-focus-key="done-leads"]')!;
    expect(done.textContent).toContain('done');
    expect(done.parentElement?.querySelector('ex-fold')?.classList.contains('open')).toBe(false);
  });
});
