import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentReturnsComponent } from './agent-returns.component';
import type { AgentReturn } from './agent-returns.models';
import type { AgentWorkIntent } from './agent-work.models';

const item = (id: string, session: number, more: Partial<AgentReturn> = {}): AgentReturn => ({ id, message: id, name: 'Task ' + session, harness: 'codex', outcome: 'returned',
  text: 'Report of ' + session, truncated: false, task: true, time: '10:00', target: { kind: 'session', session: { sessionId: session } }, ...more });

function setup(returns: readonly AgentReturn[]) {
  const fixture = TestBed.createComponent(AgentReturnsComponent);
  fixture.componentRef.setInput('returns', returns);
  fixture.detectChanges();
  const root: HTMLElement = fixture.nativeElement, intents: AgentWorkIntent[] = [], moved: HTMLElement[] = [];
  fixture.componentInstance.requested.subscribe(intent => intents.push(intent));
  fixture.componentInstance.layoutChanging.subscribe(control => moved.push(control));
  const press = (button: HTMLButtonElement) => { button.click(); fixture.detectChanges(); };
  const set = (next: readonly AgentReturn[]) => { fixture.componentRef.setInput('returns', next); fixture.detectChanges(); };
  return { fixture, root, intents, moved, press, set, lines: () => [...root.querySelectorAll<HTMLButtonElement>('ex-agent-return-line button')] };
}
const openTask = (root: HTMLElement) => [...root.querySelectorAll<HTMLButtonElement>('footer button')].find(button => button.textContent.includes('Open'))!;

describe('agents that came back', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })));
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

  it('opens one report in place, with the way to its task', () => {
    const { root, press, lines, intents, moved } = setup([item('a', 7, { repo: 'shop' })]);
    expect(lines().map(line => [line.getAttribute('aria-label'), line.getAttribute('aria-expanded')])).toEqual([['Task 7, shop, Codex: returned', 'false']]);
    expect(root.querySelector('.report')).toBeNull();
    press(lines()[0]!);
    expect(moved).toEqual([lines()[0]]);
    expect(lines()[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('#' + lines()[0]!.getAttribute('aria-controls'))?.textContent).toContain('Report of 7');
    openTask(root).click();
    expect(intents).toMatchObject([{ target: { session: { sessionId: 7 } }, action: 'open', origin: openTask(root) }]);
  });

  it('opens several to one line each, and keeps an open report when more agents come back', () => {
    const { root, press, set, lines } = setup([item('a', 7)]);
    press(lines()[0]!);
    const report = root.querySelector('.report');
    set([item('a', 7), item('b', 8, { outcome: 'failed', text: '' })]);
    expect(lines().map(line => line.getAttribute('aria-label'))).toEqual(['2 agents returned, Task 8 failed', 'Task 7, Codex: returned', 'Task 8, Codex: failed']);
    expect(lines().map(line => line.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'false']);
    expect(root.querySelector('.report')).toBe(report);
    press(lines()[2]!);
    expect(root.querySelectorAll('.report')[1]?.textContent).toContain('It left no report.');
  });

  it('says that a report was cut and where the rest is', () => {
    const { root, press, lines } = setup([item('a', 7, { truncated: true })]);
    press(lines()[0]!);
    expect(root.querySelector('footer')?.textContent).toContain('All of it is in the task.');
  });

  it('leads to a question, and closes a long report from its end', () => {
    const { root, press, lines, intents } = setup([item('a', 7, { outcome: 'decision', text: '', task: false }), item('b', 8, { text: 'Long. '.repeat(300) })]);
    press(lines()[0]!);
    press(lines()[1]!);
    expect(openTask(root).textContent).toContain('Open to answer');
    openTask(root).click();
    expect(intents).toMatchObject([{ action: 'answer' }]);
    press(lines()[2]!);
    press(root.querySelector<HTMLButtonElement>('.less')!);
    expect(lines().map(line => line.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'false']);
  });
});
