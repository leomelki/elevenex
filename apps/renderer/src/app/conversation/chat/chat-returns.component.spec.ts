import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionAgentUpdate } from '@elevenex/shared';
import type { ChatExchange } from '../conversation.models';
import { ChatComponent } from './chat.component';

beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })));
afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

const said = (id: string, more: Partial<ChatExchange> = {}): ChatExchange => ({ id, prompt: id, status: 'done', steps: [], answer: 'Fine.', ...more });
const back = (id: string, session: number, more: Partial<ChatExchange> = {}, update: Partial<SessionAgentUpdate> = {}): ChatExchange => said(id, { answer: '', ...more,
  sender: { session: { sessionId: session, title: 'Begin.' }, purpose: 'message', startsTurn: true, updates: [{ session: { sessionId: session }, outcome: 'completed', reply: 'Done.', ...update }] } });

function setup(exchanges: readonly ChatExchange[]) {
  const fixture = TestBed.createComponent(ChatComponent);
  const show = (next: readonly ChatExchange[]) => { fixture.componentRef.setInput('exchanges', next); fixture.detectChanges(); };
  fixture.componentRef.setInput('goal', { members: { 7: { task: 70, name: 'Site', harness: 'codex', reports: [] } } });
  show(exchanges);
  const root: HTMLElement = fixture.nativeElement;
  return { chat: fixture.componentInstance, root, show, lines: () => [...root.querySelectorAll('ex-agent-returns')] };
}

describe('a talk with a lead whose agents come back', () => {
  it('is one of the person and the lead, with the agents as events in between', () => {
    const { chat, root, lines } = setup([said('first'), back('a', 7), back('b', 8), back('c', 9, { answer: 'All are in.' }), said('second'), back('d', 7, { status: 'failed', error: 'No quota.' })]);
    expect([...root.querySelectorAll('ex-message')].map(message => message.getAttribute('data-user-message'))).toEqual(['first', 'second']);
    expect(lines().map(line => line.querySelector('button')?.getAttribute('aria-label'))).toEqual(['3 agents returned', 'Site, Codex: returned']);
    // Nobody spoke in two of the turns.
    expect(root.querySelectorAll('ex-turn')).toHaveLength(4);
    // The map leads to what the person said. A turn that went wrong marks the message before it.
    expect(chat.navigation()).toEqual([{ id: 'first', label: 'first', state: undefined }, { id: 'second', label: 'second', state: 'attention' }]);
  });

  it('adds the next return to the same line and leaves the rows above alone', () => {
    const talk = [said('first'), back('a', 7)], { lines, root, show } = setup(talk);
    const line = lines()[0]!, message = root.querySelector('ex-message');
    show([...talk, back('b', 8, { status: 'live', isNew: true })]);
    expect(lines()).toEqual([line]);
    expect(line.querySelector('button')?.getAttribute('aria-label')).toBe('2 agents returned');
    expect(root.querySelector('ex-message')).toBe(message);
  });

  it('leads back to the line of an agent, also when it shares one', () => {
    const { chat, root, lines } = setup([said('first'), back('a', 7), back('b', 8, { answer: 'In.' })]);
    for (const element of [...root.querySelectorAll<HTMLElement>('*')]) element.checkVisibility = () => true;
    chat.scroll()!.viewport().nativeElement.scrollTo = () => undefined;
    expect(chat.focusAgent(8)).toBe(true);
    expect(document.activeElement === lines()[0] || lines()[0]!.getAttribute('tabindex') === '-1').toBe(true);
    expect(chat.focusAgent(99)).toBe(false);
  });

  it('shows a message of an older conversation, and an assignment as before', () => {
    const { root, lines } = setup([said('brief', { sender: { session: { sessionId: 1, title: 'Lead' }, purpose: 'assignment' } }),
      said('old', { prompt: 'Use one table.', sender: { session: { sessionId: 7 }, purpose: 'message' } })]);
    expect(root.querySelector('ex-agent-assignment')?.textContent).toContain('brief');
    expect(lines()[0]?.textContent).toMatch(/Site\s*sent a message\s*Use one table\./);
    expect(root.querySelector('ex-message')).toBeNull();
  });
});
