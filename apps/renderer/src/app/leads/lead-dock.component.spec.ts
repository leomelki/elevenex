import { Component, ElementRef, computed, inject, signal, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { LeadAnswer, LeadGoal, LeadWorker } from '@elevenex/shared';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { goalView } from './goal-view';
import { keepFocus } from './kept-focus';
import { LeadDockComponent } from './lead-dock.component';
import { LeadStore, initialLimits } from './lead.store';

const option = (title: string) => ({ title, values: [], risk: 'None', impacts: [] });
const question = (id: string): NonNullable<LeadGoal['question']> => ({ id, deferred: false, choice: { title: 'Which one?', reason: '', evidence: '', waiting: '', continues: '', delegable: true, measures: [], recommend: 0, options: [option('This'), option('That')] } });
const goal = (more: Partial<LeadGoal> = {}): LeadGoal => ({ task: 1, session: 3, project: 1, title: 'Ship', next: '', revision: 1, paused: false, candidate: 'abc', branch: 'work', brief: '', summary: '', criteria: ['It works'], changes: [], used: 0,
  canUndo: false, workers: [] as readonly LeadWorker[], proof: null, limits: initialLimits, question: null, ...more });
const proven = (accepted: boolean): LeadGoal['proof'] => ({ task: 5, session: 9, candidate: 'abc', stale: false, accepted, checks: [{ criterion: 'It works', verdict: 'passed', observation: 'Seen' }] } as unknown as LeadGoal['proof']);

/** The dock where it lives: its owner says where the work goes on. */
@Component({ imports: [LeadDockComponent], template: '<div class="talk" tabindex="0"></div><ex-lead-dock (stepped)="act()" /><textarea></textarea>' })
class OwnerComponent {
  private readonly dock = viewChild.required(LeadDockComponent);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly leads = inject(LeadStore);
  protected act(): void { void this.leads.command({ action: 'accept', candidate: 'abc' }); }
  constructor() {
    keepFocus({ within: 'ex-lead-dock', pending: () => this.leads.busy(), moved: () => { if (!this.dock().focus()) this.root.querySelector<HTMLElement>('.talk')!.focus(); } });
  }
}

describe('the keyboard in what waits for a person', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

  async function setup(first: LeadGoal) {
    const now = signal(first), busy = signal(false), tab = signal(first.question ? 'Question' : 'Conversation'), next = signal<LeadGoal | null>(null);
    /** Closed while it runs, like every control of a goal. */
    const work = async () => { busy.set(true); await settle(); const goal = next(); if (goal) { now.set(goal); tab.set(goal.question && !goal.question.deferred ? 'Question' : 'Conversation'); } busy.set(false); return true; };
    const store = { goal: now, busy, tab, disabled: busy, view: computed(() => goalView(now(), false, 0)), canPush: () => false, live: () => new Map(), pick: signal(0), preview: signal(null), keys: new Subject<KeyboardEvent>(),
      showTab: (shown: string) => tab.set(shown), command: vi.fn(work), decide: vi.fn<(answer: LeadAnswer) => Promise<boolean>>(() => work()), draft: () => '', write: vi.fn() };
    TestBed.configureTestingModule({ providers: [{ provide: LeadStore, useValue: store }] });
    const fixture = TestBed.createComponent(OwnerComponent), root: HTMLElement = fixture.nativeElement;
    document.body.append(root);
    const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
    await settle();
    /** Enter on the focused button. Chromium takes the focus from a control that closes. */
    const enter = async (says: string) => {
      const button = [...root.querySelectorAll('button')].find(row => row.textContent?.includes(says))!;
      button.focus(); button.click();
      await settle(); if (document.activeElement instanceof HTMLButtonElement && document.activeElement.disabled) document.activeElement.blur();
      for (let turn = 0; turn < 4; turn++) await settle();
    };
    const focus = () => document.activeElement === document.body ? 'nothing' : document.activeElement?.className === 'talk' ? 'conversation' : document.activeElement?.textContent?.trim().replace(/\s+/gu, ' ');
    return { next, enter, focus };
  }

  it('goes from Accept to the next step', async () => {
    const { next, enter } = await setup(goal({ proof: proven(false) }));
    next.set(goal({ proof: proven(true), revision: 2 }));
    await enter('Accept');
    expect(document.activeElement?.closest('[data-phase="done"] .ways')).not.toBeNull();
    expect(document.activeElement?.getAttribute('data-variant')).toBe('primary');
  });

  it('goes from an answer to the conversation, or to the option of the next question', async () => {
    const { next, enter, focus } = await setup(goal({ question: question('a') }));
    next.set(goal({ question: question('b'), revision: 2 }));
    await enter('You decide');
    expect(focus()).toContain('This');
    next.set(goal({ revision: 3 }));
    await enter('You decide');
    expect(focus()).toBe('conversation');
  });

  it('stays on the question that was put off, and on a control whose work failed', async () => {
    const { next, enter, focus } = await setup(goal({ question: question('a') }));
    await enter('You decide');
    expect(focus()).toContain('You decide');
    next.set(goal({ question: { ...question('a'), deferred: true }, revision: 2 }));
    await enter('Not now');
    expect(focus()).toContain('Which one?');
  });

  it('opens the field for another answer with the caret in it', async () => {
    const { enter, focus } = await setup(goal({ question: question('a') }));
    await enter('Other answer');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Your own answer');
    await enter('Cancel');
    expect(focus()).toContain('This');
  });
});
