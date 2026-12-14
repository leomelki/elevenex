import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionCardComponent } from './decision-card.component';
import type { Decision, DecisionAnswerIntent, DecisionEditorDraft, DecisionLifecycle } from './decision.models';

const question: Decision = {
  id: 'dc-8',
  kind: 'question',
  lead: { id: 'lead-1', title: 'Checkout revamp', project: { name: 'Payments', hue: 'ocean' } },
  question: 'Remove the legacy coupon flow now, or keep a shim?',
  source: { taskId: 'task-813', sessionId: 'session-2051', title: 'Remove v1 coupons', agent: { harness: 'claude', mark: 'C', label: 'Claude' } },
  since: 0,
  version: 3,
  brief: { id: 'brief-1', title: 'Who still calls /v1/coupons', summary: 'Two partners still call it.', evidence: [], source: 'From 2 sessions · 40 s read' },
  options: [
    { id: 'shim', label: 'Keep it behind a shim', detail: 'Adds a deprecation header', suggested: true },
    { id: 'remove', label: 'Remove it now', detail: 'Two partners break' },
  ],
  blocks: 1,
  state: 'open',
};

describe('DecisionCard', () => {
  let fixture: ComponentFixture<DecisionCardComponent>;
  let answers: DecisionAnswerIntent[];
  const host = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const set = (name: string, value: unknown): void => { fixture.componentRef.setInput(name, value); fixture.detectChanges(); };
  const press = (key: string, target: Element = host().querySelector('section')!): void => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    fixture.detectChanges();
  };
  const button = (text: string): HTMLButtonElement =>
    [...host().querySelectorAll('button')].find(candidate => candidate.textContent?.includes(text))!;

  beforeEach(async () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0)));
    await TestBed.configureTestingModule({ imports: [DecisionCardComponent] }).compileComponents();
    fixture = TestBed.createComponent(DecisionCardComponent);
    document.body.appendChild(fixture.nativeElement);
    answers = [];
    fixture.componentInstance.answer.subscribe(answer => answers.push(answer));
    set('decision', question);
    set('now', 4 * 60_000);
  });
  afterEach(() => { fixture.nativeElement.remove(); vi.unstubAllGlobals(); });

  it('records exactly the non-suggested option you picked', () => {
    expect(button('Pick one').disabled).toBe(true);
    const remove = host().querySelector<HTMLInputElement>('input[data-option="remove"]')!;
    remove.click();
    fixture.detectChanges();
    button('Send').click();
    expect(answers).toEqual([{
      decisionId: 'dc-8', version: 3,
      draft: { choice: { kind: 'option', optionId: 'remove', label: 'Remove it now' }, note: '', delegated: false, remember: false },
    }]);
  });

  it('never preselects the suggestion and marks it', () => {
    expect([...host().querySelectorAll<HTMLInputElement>('input[type="radio"]')].some(input => input.checked)).toBe(false);
    expect(host().querySelector('label small')?.textContent).toBe('suggested');
    expect(host().textContent).toContain('4m · 1 agent waits');
  });

  it('resumes an unfinished answer only on the exact question version without submitting it', () => {
    let writing: DecisionEditorDraft | null = null;
    fixture.componentInstance.draftChange.subscribe(draft => writing = draft);
    press('2');
    expect(writing).toMatchObject({ decisionId: question.id, version: 3, picked: 'remove' });
    set('decision', { ...question, id: 'dc-9' });
    set('initialDraft', writing);
    expect(host().querySelector('input:checked')).toBeNull();
    set('decision', question);
    expect(host().querySelector('input:checked')?.getAttribute('data-option')).toBe('remove');
    set('decision', { ...question, version: 4 });
    expect(host().querySelector('input:checked')).toBeNull();
    expect(answers).toEqual([]);
  });

  it('opens the diff for a task approval without answering, and displays only its version’s progress', () => {
    const decision: Decision = { ...question, id: '18', kind: 'approval', source: undefined, reviewTaskId: '42',
      approval: { action: 'Merge #1931', primaryLabel: 'Merge', deliberate: true } };
    const review = vi.fn(), edit = vi.fn();
    fixture.componentInstance.reviewRequested.subscribe(review);
    fixture.componentInstance.approvalNoteChange.subscribe(edit);
    set('decision', decision);
    set('reviewAvailable', true);
    set('reviewProgress', { decisionId: 18, version: 2, viewed: 2, total: 4 });
    expect(host().textContent).not.toContain('files viewed');
    set('reviewProgress', { decisionId: 18, version: 3, viewed: 2, total: 4 });
    expect(host().textContent).toContain('2 of 4 files viewed');
    button('View changes').click();
    const note = host().querySelector<HTMLInputElement>('.note')!;
    note.value = 'Confirmed the migration';
    note.dispatchEvent(new Event('input'));
    expect(edit).toHaveBeenCalledWith({ decision, text: note.value });
    expect(review).toHaveBeenCalledWith(decision);
    expect(answers).toEqual([]);
  });

  it('picks with number keys and sends once, L only focuses delegation', () => {
    press('2');
    expect(host().querySelector<HTMLInputElement>('input[data-option="remove"]')!.checked).toBe(true);
    press('Enter');
    expect(answers.at(-1)?.draft.choice).toEqual({ kind: 'option', optionId: 'remove', label: 'Remove it now' });
    press('l');
    expect(answers).toHaveLength(1);
    set('decision', { ...question, id: 'dc-9' });
    press('l');
    expect(document.activeElement?.hasAttribute('data-delegate')).toBe(true);
    expect(answers).toHaveLength(1);
    button('Let the lead decide').click();
    expect(answers.at(-1)?.draft).toEqual({ choice: { kind: 'option', optionId: 'shim', label: 'Keep it behind a shim' }, note: '', delegated: true, remember: false });
  });

  it('sends custom text from Something else with Enter', () => {
    const field = host().querySelector<HTMLInputElement>('.custom-text')!;
    field.value = 'Ask the partners first';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    press('Enter', field);
    expect(answers.at(-1)?.draft.choice).toEqual({ kind: 'custom', text: 'Ask the partners first' });
  });

  it('shows Saving, then settles to one line with the exact choice', () => {
    press('2');
    set('lifecycle', { phase: 'saving' } satisfies DecisionLifecycle);
    expect(host().querySelector('section')?.getAttribute('aria-busy')).toBe('true');
    expect(button('Sending').disabled).toBe(true);
    press('1');
    expect(host().querySelector<HTMLInputElement>('input[data-option="shim"]')!.checked).toBe(false);

    set('lifecycle', { phase: 'sent', answer: { label: 'Remove it now', delegated: false, remember: false } } satisfies DecisionLifecycle);
    const settled = host().querySelector('.settled-line')!;
    expect(settled.textContent).toContain('You chose Remove it now');
    expect(settled.textContent).toContain('Sent to Checkout revamp');
    expect(host().querySelector('fieldset')).toBeNull();
    expect(host().querySelector('[role="status"]')?.textContent).toBe('Sent to Checkout revamp');

    set('lifecycle', { phase: 'acted', actedAt: 2 * 60_000, answer: { label: 'Remove it now', delegated: false, remember: false } } satisfies DecisionLifecycle);
    expect(host().querySelector('.settled-line')?.textContent).toContain('acted 2m ago');
  });

  it('keeps the draft on a failed save and Retry re-sends the same answer', () => {
    press('2');
    press('Enter');
    set('lifecycle', { phase: 'error', error: 'The engine is offline.' } satisfies DecisionLifecycle);
    expect(host().querySelector('[role="alert"]')?.textContent).toContain('The engine is offline.');
    expect(host().querySelector<HTMLInputElement>('input[data-option="remove"]')!.checked).toBe(true);
    button('Retry').click();
    expect(answers).toHaveLength(2);
    expect(answers[1]).toEqual(answers[0]);
  });

  it('shows a conflict and a withdrawal as one quiet line', () => {
    set('lifecycle', { phase: 'conflict', conflict: { label: 'Keep it behind a shim', delegated: false, remember: false } } satisfies DecisionLifecycle);
    expect(host().querySelector('.settled-line')?.textContent).toContain('Answered in another window: Keep it behind a shim');
    expect(host().textContent).not.toContain('Add a note');
    set('lifecycle', { phase: 'withdrawn', withdrawnReason: 'You took the task over' } satisfies DecisionLifecycle);
    expect(host().querySelector('.settled-line')?.textContent).toContain('Withdrawn: You took the task over');
  });

  it('starts a fresh draft for a different decision', () => {
    press('2');
    set('decision', { ...question, id: 'dc-9' });
    expect([...host().querySelectorAll<HTMLInputElement>('input[type="radio"]')].some(input => input.checked)).toBe(false);
  });

  it('approves a default-branch merge only through its action-named button', () => {
    set('decision', {
      ...question, kind: 'approval', options: [],
      approval: { action: 'Merge #1931 into main', summary: '3 files · checks passed', primaryLabel: 'Merge #1931', deliberate: true },
    } satisfies Decision);
    expect(host().textContent).not.toContain('Let the lead decide');
    expect(host().textContent).not.toContain('Next time');
    press('Enter');
    press('1');
    expect(answers).toHaveLength(0);
    expect(document.activeElement?.getAttribute('data-answer')).toBe('approve');
    host().querySelector<HTMLButtonElement>('[data-answer="approve"]')!.click();
    fixture.detectChanges();
    expect(answers).toHaveLength(0);
    expect(button('Cancel')).toBe(document.activeElement);
    press('Escape', button('Cancel'));
    expect(document.activeElement?.getAttribute('data-answer')).toBe('approve');
    button('Merge #1931').click();
    fixture.detectChanges();
    const confirm = button('Confirm Merge #1931');
    confirm.click();
    confirm.click();
    expect(answers).toHaveLength(1);
    expect(answers[0]?.draft.choice).toEqual({ kind: 'approve' });
  });

  it('offers Tell the lead to retry on a stuck decision', () => {
    set('decision', { ...question, kind: 'stuck', escalatedBy: 'elevenex' } satisfies Decision);
    expect(host().textContent).toContain("escalated to you");
    press('3');
    press('Enter');
    expect(answers[0]?.draft.choice).toEqual({ kind: 'retry' });
  });

  it('requires an explicit plan start and asks for changes', () => {
    const changes: string[] = [];
    fixture.componentInstance.changePlan.subscribe(id => changes.push(id));
    set('decision', { ...question, kind: 'plan', options: [], plan: [{ key: 'a', title: 'Retries' }, { key: 'b', title: 'Coupons', after: 'after 1' }] } satisfies Decision);
    expect(button('Start 2 tasks')).toBeTruthy();
    press('Enter');
    expect(answers).toHaveLength(0);
    button('Change').click();
    button('Start 2 tasks').click();
    expect(answers[0]?.draft.choice).toEqual({ kind: 'start' });
    expect(changes).toEqual(['dc-8']);
  });

  it('drops stale choices, confirmation and retry when the version changes', () => {
    press('2');
    set('decision', { ...question, version: 4 });
    expect(button('Pick one').disabled).toBe(true);
    const approval: Decision = { ...question, id: '21', kind: 'approval', options: [],
      approval: { action: 'Force-push topic', primaryLabel: 'Force-push', deliberate: true, commit: 'a'.repeat(40) } };
    set('decision', approval);
    host().querySelector<HTMLButtonElement>('[data-answer="approve"]')!.click();
    fixture.detectChanges();
    const confirm = host().querySelector<HTMLButtonElement>('[data-confirm-approval]')!;
    expect(confirm).toBeTruthy();
    set('decision', { ...approval, version: 5 });
    expect(host().querySelector('[data-confirm-approval]')).toBeNull();
    confirm.click();
    set('reviewProgress', { decisionId: 21, version: 5, head: 'b'.repeat(40), viewed: 3, total: 3 });
    expect(host().querySelector<HTMLButtonElement>('[data-answer="approve"]')!.disabled).toBe(true);
    expect(host().textContent).toContain('different commit');
    expect(answers).toHaveLength(0);
  });

  it('never sends a pending choice while opening evidence or a rule', () => {
    press('2');
    press('Enter', host().querySelector('summary')!);
    press('Enter', host().querySelector('.remember input')!);
    expect(answers).toHaveLength(0);
  });

  it('ignores repeated keys, composition and read-only input', () => {
    press('2');
    for (const mode of [{ repeat: true }, { isComposing: true }]) {
      host().querySelector('section')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...mode }));
    }
    set('readOnly', true);
    press('Enter');
    expect(host().querySelector('fieldset')).toBeNull();
    expect(answers).toHaveLength(0);
  });

  it('focuses the question heading for the queue', () => {
    fixture.componentInstance.focusQuestion();
    expect(document.activeElement?.tagName).toBe('H3');
  });
});
