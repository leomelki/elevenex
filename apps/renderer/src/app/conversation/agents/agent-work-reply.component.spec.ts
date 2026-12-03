import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentWorkReplyComponent } from './agent-work-reply.component';
import type { AgentWorkIntent, AgentWorkReply } from './agent-work.models';

const session = { kind: 'session' as const, session: { sessionId: 4, title: 'Review retries', selection: { provider: 'claude', model: 'Opus' } } };
const native = { kind: 'native' as const, title: 'hello one', agentId: 'child', target: { kind: 'native' as const, agentId: 'child' } };

function setup(reply: AgentWorkReply) {
  vi.stubGlobal('matchMedia', () => ({
    matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  const fixture = TestBed.createComponent(AgentWorkReplyComponent);
  fixture.componentRef.setInput('reply', reply);
  fixture.detectChanges();
  const root: HTMLElement = fixture.nativeElement;
  const intents: AgentWorkIntent[] = [];
  fixture.componentInstance.requested.subscribe(intent => intents.push(intent));
  return { fixture, root, intents };
}
afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

describe('agent work reply', () => {
  it('reads an Elevenex and a harness message the same way, body first', () => {
    for (const sender of [session, native]) {
      const { root } = setup({ sender, delivery: 'completed', text: 'All checks pass.', truncated: false });
      expect(root.querySelector('article')?.getAttribute('aria-label')).toBe(sender.kind === 'session' ? 'Review retries finished' : 'hello one finished');
      expect(root.querySelector('.body')?.textContent).toContain('All checks pass.');
      // A short body needs no disclosure and no footer.
      expect(root.querySelector('footer')).toBeNull();
      TestBed.resetTestingModule();
    }
  });

  it('opens the transcript of a session and inspects a harness agent', () => {
    const fromSession = setup({ sender: session, delivery: 'message', text: 'Done.', truncated: false });
    fromSession.root.querySelector<HTMLButtonElement>('.open button')!.click();
    expect(fromSession.intents).toMatchObject([{ target: session, action: 'open' }]);
    TestBed.resetTestingModule();
    const fromNative = setup({ sender: native, delivery: 'message', text: 'Done.', truncated: false });
    fromNative.root.querySelector<HTMLButtonElement>('.open button')!.click();
    expect(fromNative.intents).toMatchObject([{ target: native.target, action: 'inspect' }]);
  });

  it('offers an answer for a decision and nothing to open without a target', () => {
    const decision = setup({ sender: session, delivery: 'decision', text: '', truncated: false });
    const answer = decision.root.querySelector<HTMLButtonElement>('header button');
    expect(answer?.textContent?.trim()).toBe('Answer');
    answer!.click();
    expect(decision.intents).toMatchObject([{ action: 'answer' }]);
    TestBed.resetTestingModule();
    const unlinked = setup({ sender: { kind: 'native', title: 'Agent' }, delivery: 'stopped', text: '', truncated: false });
    expect(unlinked.root.querySelector('header button')).toBeNull();
  });

  it('says when a harness kept the message text private', () => {
    const { root } = setup({ sender: native, delivery: 'message', text: '', truncated: false, withheld: true });
    expect(root.querySelector('.body')).toBeNull();
    expect(root.querySelector('.withheld')?.textContent).toContain('isn’t available');
  });

  it('clamps a long body and reveals it with one control', () => {
    const text = Array.from({ length: 12 }, (_, line) => 'Line ' + line).join('\n\n');
    const { fixture, root } = setup({ sender: native, delivery: 'completed', text, truncated: true });
    const more = root.querySelector<HTMLButtonElement>('footer .more')!;
    expect(root.querySelector('.inbound')?.classList).toContain('clamped');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(root.querySelector('footer')?.textContent).toContain('Excerpt');
    more.click();
    fixture.detectChanges();
    expect(root.querySelector('.inbound')?.classList).not.toContain('clamped');
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(more.textContent).toContain('Show less');
  });
});
