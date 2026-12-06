import { OverlayContainer } from '@angular/cdk/overlay';
import { TestBed } from '@angular/core/testing';
import type { TaskTerminalAgent } from '@elevenex/shared';
import { TerminalShareMenuComponent, type TerminalShareAction } from './terminal-share-menu.component';

const shared = (control: TaskTerminalAgent['control'], sessionId = 7): TaskTerminalAgent =>
  ({ shared: true, runId: 'run', sessionId, state: 'running', control });

describe('Terminal share menu', () => {
  function setup(agent?: TaskTerminalAgent) {
    const fixture = TestBed.createComponent(TerminalShareMenuComponent);
    fixture.componentRef.setInput('sessionId', 7);
    fixture.componentRef.setInput('sessionTitle', 'Fix login');
    fixture.componentRef.setInput('agent', agent);
    const actions: TerminalShareAction[] = [];
    fixture.componentInstance.action.subscribe(action => actions.push(action));
    fixture.detectChanges();
    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    const overlay = TestBed.inject(OverlayContainer).getContainerElement();
    const open = async () => { trigger.click(); fixture.detectChanges(); await fixture.whenStable(); };
    const items = () => [...overlay.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')];
    const item = (index: number) => {
      const found = items()[index];
      if (!found) throw new Error(`Missing menu item ${index}`);
      return found;
    };
    return { fixture, trigger, overlay, actions, open, items, item };
  }

  it('offers watch or watch-and-type access for a private terminal', async () => {
    const { trigger, overlay, actions, open, items, item } = setup();
    expect(trigger.getAttribute('aria-label')).toBe('Share with agent');
    await open();
    expect(overlay.textContent).toContain('Share with Fix login');
    expect(items().map(item => item.textContent?.trim().split('.')[0])).toEqual(['WatchRead-only', 'Watch and typeThe agent can run commands']);
    expect(overlay.textContent).not.toContain('Stop sharing');
    item(1).click();
    expect(actions).toEqual(['share-input']);
  });

  it('marks the current mode, ignores re-selecting it, and can stop sharing', async () => {
    const { trigger, actions, open, item } = setup(shared('command'));
    expect(trigger.getAttribute('aria-label')).toBe('Shared with agent');
    await open();
    expect(item(0).getAttribute('aria-checked')).toBe('true');
    item(0).click();
    expect(actions).toEqual([]);
    await open();
    item(2).click();
    expect(actions).toEqual(['unshare']);
  });

  it('identifies a share held by another conversation without checking a mode', async () => {
    const { trigger, overlay, open, items } = setup(shared('agent', 3));
    expect(trigger.getAttribute('aria-label')).toBe('Agent can type · shared with conversation #3');
    await open();
    expect(overlay.textContent).toContain('Shared with conversation #3');
    expect(items().some(item => item.getAttribute('aria-checked') === 'true')).toBe(false);
  });
});
