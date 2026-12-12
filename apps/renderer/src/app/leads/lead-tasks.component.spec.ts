import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeadTasksComponent } from './lead-tasks.component';
import type { LeadEntryView, LeadMessageState } from './lead.models';

const ENTRIES: readonly LeadEntryView[] = [
  { entryKey: 'retries', title: 'Idempotent retries', stage: 'ready', taskId: 't1', execution: 'idle', pr: '#1931', line: 'Retries are idempotent.' },
  { entryKey: 'coupons', title: 'Remove v1 coupons', stage: 'working', taskId: 't2', waitingOn: 'you', execution: 'idle' },
  { entryKey: 'e2e', title: 'E2E tests', stage: 'working', taskId: 't3', execution: 'quiet', quietFor: '14m' },
  { entryKey: 'build', title: 'Long build', stage: 'working', taskId: 't4', execution: 'running', longCommand: { command: 'pnpm test', elapsed: '22m' } },
  { entryKey: 'docs', title: 'Docs', stage: 'queued', taskId: null, waitingOn: 'task', after: ['retries', 'coupons'] },
  { entryKey: 'gone', title: 'Gone', stage: 'released', taskId: 't9' },
];

describe('LeadTasks', () => {
  let fixture: ComponentFixture<LeadTasksComponent>;
  let root: HTMLElement;
  const set = (name: string, value: unknown) => { fixture.componentRef.setInput(name, value); fixture.detectChanges(); };
  const card = (key: string) => root.querySelector<HTMLElement>(`[data-entry-key="${key}"]`)!;

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }));
    await TestBed.configureTestingModule({ imports: [LeadTasksComponent] }).compileComponents();
    fixture = TestBed.createComponent(LeadTasksComponent);
    root = fixture.nativeElement as HTMLElement;
    document.body.append(root);
    set('lead', { id: 'l', title: 'Checkout revamp' });
    set('entries', ENTRIES);
  });
  afterEach(() => { root.remove(); vi.unstubAllGlobals(); });

  it('lists cards in plan order with states in words, without a waiting strip or released tasks', () => {
    expect(Array.from(root.querySelectorAll('.card strong'), node => node.textContent)).toEqual(['Idempotent retries', 'Remove v1 coupons', 'E2E tests', 'Long build', 'Docs']);
    expect(root.querySelector('.summary')?.textContent).toContain('5 tasks · 1 waiting on you · 2 working · 1 ready · 1 next');
    const state = (key: string) => card(key).querySelector('.state')?.textContent?.trim();
    expect(state('retries')).toBe('Ready for review · #1931');
    expect(state('coupons')).toBe('Waiting on you');
    expect(state('e2e')).toBe('Quiet · 14m · nothing running');
    expect(state('build')).toBe('Running pnpm test · 22m');
    expect(state('docs')).toBe('Up next · after 1 and 2');
    expect(card('docs').querySelector<HTMLButtonElement>('.open')!.disabled).toBe(true);
    expect(card('docs').querySelector('.actions')).toBeNull();
  });

  it('offers Decide on a waiting card, and Stop only for work that is running', () => {
    const decisions: string[] = [];
    fixture.componentInstance.openDecision.subscribe(key => decisions.push(key));
    card('coupons').querySelector<HTMLButtonElement>('.decide')!.click();
    expect(decisions).toEqual(['coupons']);
    expect(card('retries').querySelector('[icon="stop"]')).toBeNull();
    expect(card('e2e').querySelector('[icon="stop"]')).not.toBeNull();
  });

  it('can open code, a diff, a terminal or a PR without opening the task conversation', () => {
    const tools = vi.fn(), open = vi.fn();
    fixture.componentInstance.toolRequested.subscribe(tools);
    fixture.componentInstance.openTask.subscribe(open);
    set('peek', async () => ({}));
    set('entries', [{ ...ENTRIES[0]!, branch: 'feat/retries', diff: { add: 12, del: 4 }, prUrl: 'https://example.test/pr/1931' }]);
    const row = card('retries');
    row.querySelector<HTMLButtonElement>('.branch')!.click();
    row.querySelector<HTMLButtonElement>('.diff')!.click();
    row.querySelector<HTMLButtonElement>('[aria-label="Open Terminal for Idempotent retries"]')!.click();
    row.querySelector<HTMLButtonElement>('.review-action')!.click();
    expect(tools.mock.calls.map(([intent]) => intent)).toEqual([
      { taskId: 't1', tool: 'code' }, { taskId: 't1', tool: 'changes' },
      { taskId: 't1', tool: 'terminal' }, { taskId: 't1', tool: 'changes' },
    ]);
    expect(row.querySelector('a.pr')?.getAttribute('href')).toBe('https://example.test/pr/1931');
    expect(row.querySelector('button button, button a, a button')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps a message draft while it is sending or failed, and clears it once settled', async () => {
    const sent: unknown[] = [];
    fixture.componentInstance.messageRequested.subscribe(message => {
      sent.push(message);
      set('messageStates', new Map<string, LeadMessageState>([['t3', 'sending']]));
    });
    card('e2e').querySelector<HTMLButtonElement>('[data-message-trigger] button')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const input = card('e2e').querySelector<HTMLInputElement>('input')!;
    expect(document.activeElement).toBe(input);
    input.value = 'Use the local mocks';
    input.dispatchEvent(new Event('input'));
    input.form!.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    expect(sent).toEqual([{ taskId: 't3', text: 'Use the local mocks' }]);
    expect(input.readOnly).toBe(true);
    set('messageStates', new Map<string, LeadMessageState>([['t3', { error: 'Lead unavailable' }]]));
    expect(input.value).toBe('Use the local mocks');
    expect(card('e2e').querySelector('.hint')?.textContent).toContain('Not sent: Lead unavailable');
    input.form!.dispatchEvent(new Event('submit'));
    set('messageStates', new Map());
    expect(card('e2e').querySelector('ex-fold')?.classList.contains('open')).toBe(false);
    expect(input.value).toBe('');
  });

  it('confirms one task only, cancels on Escape and discards a confirmation after ownership changes', () => {
    const stop = vi.fn(), take = vi.fn();
    fixture.componentInstance.stopRequested.subscribe(stop);
    fixture.componentInstance.takeOver.subscribe(take);
    const trigger = card('e2e').querySelector<HTMLButtonElement>('[data-task-action="stop"] button')!;
    trigger.click();
    fixture.detectChanges();
    const cancel = card('e2e').querySelector<HTMLButtonElement>('[data-cancel-task]')!;
    expect(document.activeElement).toBe(cancel);
    cancel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(document.activeElement).toBe(trigger);
    trigger.click();
    fixture.detectChanges();
    set('entries', ENTRIES.map(entry => ({ ...entry, ownershipVersion: 4 })));
    expect(root.querySelector('[data-confirm-task]')).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    card('e2e').querySelector<HTMLButtonElement>('[data-task-action="take"] button')!.click();
    fixture.detectChanges();
    const confirm = card('e2e').querySelector<HTMLButtonElement>('[data-confirm-task]')!;
    confirm.click(); confirm.click();
    expect(take.mock.calls).toEqual([['t3']]);
  });

  it('keeps unsent messages and confirmations scoped to their agent when switching leads', () => {
    const row = card('e2e');
    row.querySelector<HTMLButtonElement>('[data-message-trigger] button')!.click();
    fixture.detectChanges();
    const input = row.querySelector<HTMLInputElement>('input')!;
    input.value = 'Only for the first agent';
    input.dispatchEvent(new Event('input'));
    row.querySelector<HTMLButtonElement>('[data-task-action="stop"] button')!.click();
    fixture.detectChanges();
    set('lead', { id: 'another', title: 'Refunds' });
    expect(root.querySelector('[data-confirm-task]')).toBeNull();
    expect(card('e2e').querySelector<HTMLInputElement>('input')!.value).toBe('');
  });

  it('passes focus to the next card when a taken-over card leaves', async () => {
    const open = card('coupons').querySelector<HTMLButtonElement>('.open')!;
    open.focus();
    set('entries', ENTRIES.filter(entry => entry.entryKey !== 'coupons'));
    await fixture.whenStable();
    expect(document.activeElement).toBe(card('e2e').querySelector('.open'));
  });

  it('explains an empty plan, and shows skeleton cards while the plan is still loading', () => {
    set('entries', []);
    expect(root.querySelector('.summary')).toBeNull();
    expect(root.querySelector('.empty')?.textContent).toContain('No tasks yet');
    set('loading', true);
    expect(root.querySelector('.empty')).toBeNull();
    expect(root.querySelector('ex-skeleton')).not.toBeNull();
    set('entries', ENTRIES);
    expect(root.querySelector('ex-skeleton')).toBeNull();
    expect(root.querySelectorAll('.card')).toHaveLength(5);
  });
});
