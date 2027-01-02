import { Component, computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { LeadCommand, LeadGoal, LeadReceipt, LeadRepo } from '@elevenex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LeadCloseComponent } from './lead-close.component';
import { initialLimits, LeadStore } from './lead.store';

const repo = (id: number, name: string, more: Partial<LeadRepo> = {}): LeadRepo => ({ repo: id, name, path: '/' + name, task: id, branch: 'work', candidate: 'commit-' + name, ...more });
const base: LeadGoal = {
  task: 1, session: 2, project: 3, revision: 4, candidate: 'commit-app', branch: 'work', paused: false, limits: initialLimits, title: 'Review', summary: '', brief: '', next: '',
  criteria: [], workers: [], used: 0, question: null, canUndo: false, changes: [], proof: null,
};
const receipt: LeadReceipt = { task: 1, session: 2, revision: 5, child: null, prompt: null, delivery: null };

@Component({ imports: [LeadCloseComponent], template: '<div data-modal-window><ex-lead-close /></div>' })
class HostComponent {}

function setup(start: LeadGoal, remotes: readonly (readonly [number, string])[] = []) {
  const goal = signal(start), error = signal('');
  const command = vi.fn<(command: LeadCommand, goal: LeadGoal) => Promise<LeadReceipt | null>>().mockResolvedValue(receipt);
  const leads = { goal, error, command, lead: signal(true), busy: signal(false), disabled: signal(false), remote: signal('origin'), remotes: signal(new Map(remotes)),
    view: computed(() => ({ task: goal().task })), workspace: { scopeId: signal('machine') } };
  TestBed.configureTestingModule({ providers: [{ provide: LeadStore, useValue: leads }] });
  const fixture = TestBed.createComponent(HostComponent);
  fixture.detectChanges();
  const close = fixture.debugElement.children[0]!.children[0]!.componentInstance as LeadCloseComponent;
  const ask = (push: boolean) => { close.ask(goal(), push); fixture.detectChanges(); };
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const words = () => dialog().textContent.replace(/\s+/g, ' ');
  const press = async (text: string) => {
    [...dialog().querySelectorAll('button')].find(button => button.textContent.trim() === text)!.click();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  return { fixture, goal, error, command, ask, dialog, words, press };
}

describe('closing a goal', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('names one branch for one repository and sends what an older engine expects', async () => {
    const { ask, dialog, words, press, command } = setup(base);
    ask(true);
    expect(words()).toContain('Push commit-app to origin/work');
    expect(dialog().querySelector('ul')).toBeNull();
    await press('Push and close');
    expect(command).toHaveBeenCalledExactlyOnceWith({ action: 'close', candidate: 'commit-app', remote: 'origin', children: [] }, base);
  });

  it('asks once for all repositories and pushes only those that were chosen', async () => {
    const start = { ...base, repos: [repo(1, 'app'), repo(5, 'kit'), repo(6, 'docs')] };
    const { ask, dialog, words, press, command, fixture } = setup(start, [[1, 'origin'], [5, 'upstream']]);
    ask(true);
    expect(words()).toMatch(/app ?Push commit-app to origin\/work.*kit ?Push commit-kit to upstream\/work.*docs ?Local only, on work/);
    expect(dialog().querySelectorAll('[role="switch"]')).toHaveLength(2);
    dialog().querySelector<HTMLElement>('[role="switch"]')!.click();
    fixture.detectChanges();
    expect(words()).toMatch(/app ?Local only/);
    await press('Push and close');
    expect(command.mock.calls[0]![0]).toEqual({ action: 'close', candidate: 'commit-app', remote: null, children: [], remotes: [{ repo: 5, remote: 'upstream' }] });
  });

  it('shows what a push that stopped half way has pushed, and goes on with the rest', async () => {
    const start = { ...base, repos: [repo(1, 'app'), repo(5, 'kit')] };
    const { ask, words, press, command, goal, error } = setup(start, [[1, 'origin'], [5, 'origin']]);
    command.mockImplementationOnce(async () => {
      goal.set({ ...start, revision: 5, repos: [repo(1, 'app', { published: { candidate: 'commit-app', remote: 'origin' } }), repo(5, 'kit')] });
      error.set('kit rejected the push.');
      return null;
    });
    ask(true);
    await press('Push and close');
    expect(words()).toMatch(/app ?Pushed to origin\/work.*kit ?Push commit-kit to origin\/work/);
    expect(words()).toContain('kit rejected the push.');
    await press('Push and close');
    expect(command.mock.calls[1]).toEqual([{ action: 'close', candidate: 'commit-app', remote: null, children: [], remotes: [{ repo: 5, remote: 'origin' }] }, goal()]);
  });

  it('asks again when the work is not what was agreed to', async () => {
    const start = { ...base, repos: [repo(1, 'app'), repo(5, 'kit')] };
    const { ask, words, dialog, goal, fixture } = setup(start, [[1, 'origin'], [5, 'origin']]);
    ask(true);
    goal.set({ ...start, repos: [repo(1, 'app'), repo(5, 'kit', { candidate: 'newer' })] });
    fixture.detectChanges();
    expect(words()).toContain('The goal changed');
    expect(dialog().querySelector<HTMLButtonElement>('button[data-variant="primary"]')!.disabled).toBe(true);
  });
});
