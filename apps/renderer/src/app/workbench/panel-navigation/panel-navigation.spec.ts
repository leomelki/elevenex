import { InteractivityChecker } from '@angular/cdk/a11y';
import { OverlayContainer } from '@angular/cdk/overlay';
import { TestBed } from '@angular/core/testing';
import {
  PANEL_TOOLS, PanelCommandPaletteComponent, PanelTargetPickerComponent, PanelTargetStripComponent, PanelToolPreferences, PanelToolRailComponent,
  type PanelTarget, type PanelTaskSearch,
} from './index';
import { panelTaskSearchText } from './panel-command-search';

const targets: readonly PanelTarget[] = [
  { id: null, label: 'All tasks', detail: '2 tasks', tools: ['tasks', 'changes'] },
  { id: 8, label: 'Checkout layout', detail: 'Working', harness: 'codex', tools: ['browser', 'terminal'] },
  { id: 12, label: 'Payment flow', detail: 'Ready for review', harness: 'claude' },
];

function press(element: Element, key: string, modifiers: KeyboardEventInit = {}): void {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }));
}

describe('Panel navigation controls', () => {
  beforeEach(() => {
    localStorage.removeItem('elevenex.panel.tools.v1');
    vi.stubGlobal('matchMedia', () => ({
      matches: true, addEventListener: () => undefined, removeEventListener: () => undefined,
      addListener: () => undefined, removeListener: () => undefined,
    }));
    // jsdom has no layout boxes for the CDK focus trap's visibility check.
    vi.spyOn(InteractivityChecker.prototype, 'isVisible').mockReturnValue(true);
  });
  afterEach(() => { localStorage.removeItem('elevenex.panel.tools.v1'); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('keeps the tool rail usable when closed, announces real badges and moves focus before opening', () => {
    const fixture = TestBed.createComponent(PanelToolRailComponent);
    fixture.componentRef.setInput('tool', 'changes');
    fixture.componentRef.setInput('tools', PANEL_TOOLS.map(tool => tool.id === 'changes'
      ? { ...tool, badge: { count: 2, label: '2 tasks ready for review' } } : tool));
    const requested = vi.fn();
    fixture.componentInstance.toolRequested.subscribe(requested);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const changes = root.querySelector<HTMLButtonElement>('[data-panel-tool="changes"]')!;
    const browser = root.querySelector<HTMLButtonElement>('[data-panel-tool="browser"]')!;
    expect(changes.tabIndex).toBe(0);
    expect(changes.getAttribute('aria-pressed')).toBe('false');
    expect(changes.getAttribute('aria-label')).toContain('2 tasks ready for review');
    changes.focus();
    press(changes, 'ArrowDown');
    expect(document.activeElement).toBe(browser);
    expect(requested).not.toHaveBeenCalled();
    browser.click();
    expect(requested).toHaveBeenCalledExactlyOnceWith('browser');
    fixture.componentRef.setInput('tool', 'browser');
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    expect(browser.getAttribute('aria-pressed')).toBe('true');
  });

  it('updates tool order, shortcuts and visibility from the keyboard, and can restore the defaults', async () => {
    const fixture = TestBed.createComponent(PanelToolRailComponent);
    fixture.componentRef.setInput('tool', 'changes');
    fixture.componentRef.setInput('tools', PANEL_TOOLS);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const overlay = TestBed.inject(OverlayContainer).getContainerElement();
    const settings = root.querySelector<HTMLButtonElement>('[aria-label="Customize tools"]')!;
    settings.focus(); settings.click(); fixture.detectChanges(); await fixture.whenStable();
    overlay.querySelector<HTMLButtonElement>('[aria-label="Move Changes up"]')!.click();
    fixture.detectChanges(); await fixture.whenStable();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Move Changes down');
    expect(root.querySelector('[data-panel-tool]')?.getAttribute('data-panel-tool')).toBe('changes');
    expect(root.querySelector('[data-panel-tool="changes"]')?.getAttribute('aria-keyshortcuts')).toBe('Alt+1');
    overlay.querySelector<HTMLButtonElement>('[aria-label="Show Changes on the tool rail"]')!.click();
    fixture.detectChanges();
    expect(root.querySelector('[data-panel-tool="changes"]')).toBeNull();
    expect(root.querySelector('[data-panel-tool="tasks"]')?.getAttribute('aria-keyshortcuts')).toBe('Alt+1');
    expect(localStorage.getItem('elevenex.panel.tools.v1')).toContain('"hidden":["changes"]');
    overlay.querySelector<HTMLButtonElement>('footer button')!.click(); fixture.detectChanges();
    expect(localStorage.getItem('elevenex.panel.tools.v1')).toBeNull();
    expect(root.querySelector('[data-panel-tool="changes"]')?.getAttribute('aria-keyshortcuts')).toBe('Alt+2');
    overlay.querySelector<HTMLButtonElement>('button.done')!.click();
    fixture.detectChanges(); await fixture.whenStable();
    await vi.waitFor(() => expect(document.activeElement).toBe(settings));
  });

  it('restores valid saved tools, appends new tools and follows settings changed in another window', () => {
    const key = 'elevenex.panel.tools.v1';
    const available = PANEL_TOOLS.filter(item => ['changes', 'browser', 'code'].includes(item.id));
    localStorage.setItem(key, JSON.stringify({ order: ['code', 'old-tool', 'code', 'browser'], hidden: ['browser', 42] }));
    const preferences = TestBed.inject(PanelToolPreferences);
    expect(preferences.arrange(available).map(item => item.id)).toEqual(['code', 'changes']);
    localStorage.setItem(key, '{');
    window.dispatchEvent(new StorageEvent('storage', { key }));
    expect(preferences.arrange(available).map(item => item.id)).toEqual(['changes', 'browser', 'code']);
    for (const item of available) preferences.setShown(item.id, false);
    expect(preferences.arrange(available)).toEqual([]);
    preferences.reset();
    expect(preferences.arrange(available)).toEqual(available);
  });

  it('distinguishes no task from the whole lead and closes the task menu when the panel closes', async () => {
    const fixture = TestBed.createComponent(PanelTargetPickerComponent);
    fixture.componentRef.setInput('targets', targets.slice(1));
    fixture.componentRef.setInput('taskId', null);
    const requested = vi.fn();
    fixture.componentInstance.targetRequested.subscribe(requested);
    fixture.detectChanges();
    const trigger = (fixture.nativeElement as HTMLElement).querySelector('button')!;
    expect(trigger.getAttribute('aria-label')).toBe('Choose a task');
    trigger.click();
    const overlay = TestBed.inject(OverlayContainer).getContainerElement();
    fixture.detectChanges(); await fixture.whenStable();
    const options = overlay.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
    expect(options).toHaveLength(2);
    options[0]!.click();
    expect(requested).toHaveBeenCalledExactlyOnceWith(8);
    fixture.componentRef.setInput('targets', targets);
    fixture.detectChanges();
    expect(trigger.getAttribute('aria-label')).toBe('Task shown: All tasks');
    trigger.click(); fixture.detectChanges();
    fixture.componentRef.setInput('active', false);
    fixture.detectChanges(); await fixture.whenStable();
    expect(overlay.querySelector('[role="menu"]')).toBeNull();
  });

  it('pins and follows through controlled intent', () => {
    const fixture = TestBed.createComponent(PanelTargetPickerComponent);
    fixture.componentRef.setInput('targets', targets);
    fixture.componentRef.setInput('taskId', 12);
    const requested = vi.fn();
    fixture.componentInstance.pinRequested.subscribe(requested);
    fixture.detectChanges();
    const pin = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('button[aria-pressed]')!;
    expect(pin.getAttribute('aria-label')).toContain('Payment flow');
    pin.click();
    expect(requested).toHaveBeenCalledWith(true);
    expect(pin.getAttribute('aria-pressed')).toBe('false');
    fixture.componentRef.setInput('pinned', true);
    fixture.detectChanges();
    pin.click();
    expect(requested).toHaveBeenLastCalledWith(false);
  });

  it('offers opt-in lead following even with just one target and exposes a direct way to stop', async () => {
    const fixture = TestBed.createComponent(PanelTargetPickerComponent);
    fixture.componentRef.setInput('targets', [targets[1]]);
    fixture.componentRef.setInput('taskId', 8);
    fixture.componentRef.setInput('followAvailable', true);
    const requested = vi.fn();
    fixture.componentInstance.followChange.subscribe(requested);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    root.querySelector('button')!.click(); fixture.detectChanges(); await fixture.whenStable();
    const overlay = TestBed.inject(OverlayContainer).getContainerElement();
    const follow = overlay.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    expect(follow.textContent).toContain('Follow lead updates');
    follow.click();
    expect(requested).toHaveBeenCalledExactlyOnceWith(true);
    fixture.componentRef.setInput('following', true); fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('[aria-label="Stop following lead updates"]')!.click();
    expect(requested).toHaveBeenLastCalledWith(false);
  });

  it('uses one tab stop for task shortcuts and exposes the task and state on each mark', () => {
    const fixture = TestBed.createComponent(PanelTargetStripComponent);
    fixture.componentRef.setInput('targets', targets);
    fixture.componentRef.setInput('taskId', 12);
    const requested = vi.fn();
    fixture.componentInstance.targetRequested.subscribe(requested);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const buttons = root.querySelectorAll('button');
    expect(root.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
    expect(buttons[2]!.getAttribute('aria-label')).toBe('Payment flow, Ready for review');
    buttons[2]!.focus();
    press(buttons[2]!, 'Home');
    expect(document.activeElement).toBe(buttons[0]);
    buttons[0]!.click();
    expect(requested).toHaveBeenCalledExactlyOnceWith(null);
  });

  function palette() {
    const fixture = TestBed.createComponent(PanelCommandPaletteComponent);
    fixture.componentRef.setInput('taskId', 8);
    fixture.componentRef.setInput('targets', targets);
    fixture.componentRef.setInput('tools', PANEL_TOOLS);
    fixture.componentRef.setInput('open', true);
    const go = vi.fn();
    fixture.componentInstance.placeRequested.subscribe(go);
    fixture.detectChanges();
    const overlay = TestBed.inject(OverlayContainer).getContainerElement();
    return { fixture, overlay, go };
  }

  it('finds a task and tool in either word order, accepts keyboard input and filters unavailable tools', async () => {
    const { fixture, overlay, go } = palette();
    await fixture.whenStable();
    const field = overlay.querySelector<HTMLInputElement>('[role="combobox"]')!;
    expect(document.activeElement).toBe(field);
    const search = (value: string) => {
      field.value = value; field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    for (const q of ['pay brow', 'brow PAY']) {
      search(q);
      const options = overlay.querySelectorAll('[role="option"]');
      expect(options).toHaveLength(1);
      expect(options[0]!.querySelector('mark')?.textContent).toBe('Brow');
      expect(options[0]!.querySelector('.name')?.textContent).toBe('Browser');
      expect(options[0]!.querySelector('.detail')?.textContent).toBe('Payment flow');
      expect(options[0]!.id).toBe(field.getAttribute('aria-activedescendant'));
      press(field, 'Enter');
      expect(go).toHaveBeenLastCalledWith({ taskId: 12, tool: 'browser' });
    }
    search('checkout code');
    expect(overlay.querySelector('[role="option"]')).toBeNull();
    expect(field.hasAttribute('aria-activedescendant')).toBe(false);
    search('checkout shell');
    press(field, 'Enter');
    expect(go).toHaveBeenLastCalledWith({ taskId: 8, tool: 'terminal' });
  });

  it('deduplicates recent places, skips vanished tasks, cycles to previous places and searches beyond them', async () => {
    const { fixture, overlay, go } = palette();
    fixture.componentRef.setInput('recentOnly', true);
    fixture.componentRef.setInput('tool', 'browser');
    fixture.componentRef.setInput('recent', [
      { taskId: 8, tool: 'browser' }, { taskId: 123, tool: 'code' },
      { taskId: 12, tool: 'changes' }, { taskId: 8, tool: 'browser' },
    ]);
    fixture.detectChanges(); await fixture.whenStable();
    const field = overlay.querySelector<HTMLInputElement>('input')!;
    expect(overlay.querySelectorAll('[role="option"]')).toHaveLength(2);
    press(field, 'Enter');
    expect(go).toHaveBeenLastCalledWith({ taskId: 12, tool: 'changes' });
    press(field, 'Tab', { ctrlKey: true }); press(field, 'Enter');
    expect(go).toHaveBeenLastCalledWith({ taskId: 8, tool: 'browser' });
    fixture.componentRef.setInput('recent', []); fixture.detectChanges();
    expect(overlay.textContent).toContain('No recent places yet');
    field.value = 'all diff'; field.dispatchEvent(new Event('input')); fixture.detectChanges();
    press(field, 'Enter');
    expect(go).toHaveBeenLastCalledWith({ taskId: null, tool: 'changes' });
  });

  it('keeps a bounded result window with keyboard and pointer access to later pages', async () => {
    const { fixture, overlay, go } = palette();
    fixture.componentRef.setInput('targets', Array.from({ length: 60 }, (_, i) =>
      ({ id: i + 1, label: 'Task ' + (i + 1), tools: ['browser'] })));
    fixture.detectChanges(); await fixture.whenStable();
    const field = overlay.querySelector<HTMLInputElement>('input')!;
    expect(overlay.querySelectorAll('[role="option"]')).toHaveLength(24);
    press(field, 'ArrowUp'); fixture.detectChanges();
    const active = overlay.querySelector('[aria-selected="true"]');
    expect(active?.getAttribute('aria-posinset')).toBe('60');
    expect(active?.getAttribute('aria-setsize')).toBe('60');
    press(field, 'Enter');
    expect(go).toHaveBeenLastCalledWith({ taskId: 60, tool: 'browser' });
    overlay.querySelector<HTMLButtonElement>('[aria-label="Previous results"]')!.click(); fixture.detectChanges();
    expect(overlay.querySelector('[aria-selected="true"]')?.getAttribute('aria-posinset')).toBe('25');
    expect(document.activeElement).toBe(field);
  });

  it('passes task words to workspace search and resolves tool-only or recent searches locally', () => {
    expect(panelTaskSearchText('  brow   Migrate checkout API ')).toBe('Migrate checkout API');
    expect(panelTaskSearchText('checkout batch SHELL')).toBe('checkout batch');
    for (const local of ['x', 'browser', 'brow', 'shell', 'artifacts', 'All tasks', 'recent places']) {
      expect(panelTaskSearchText(local)).toBe('');
    }
  });

  it('cancels on typing, scope replacement and close, and ignores old workspace replies', async () => {
    const { fixture, overlay, go } = palette();
    const pending: { text: string; signal: AbortSignal; finish: (tasks: readonly PanelTarget[]) => void }[] = [];
    const search: PanelTaskSearch = (text, signal) => new Promise(finish => pending.push({ text, signal, finish }));
    fixture.componentRef.setInput('searchTasks', search); fixture.detectChanges(); await fixture.whenStable();
    const field = overlay.querySelector<HTMLInputElement>('input')!;
    const type = (text: string) => { field.value = text; field.dispatchEvent(new Event('input')); fixture.detectChanges(); };
    type('brow next');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    type('brow next turn');
    expect(pending[0]!.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const nextScope: PanelTaskSearch = (text, signal) => search(text, signal);
    fixture.componentRef.setInput('searchTasks', nextScope); fixture.detectChanges();
    expect(pending[1]!.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2]!.text).toBe('next turn');
    pending[2]!.finish([{ id: 304, label: 'Next turn checkout' }]);
    pending[1]!.finish([{ id: 19, label: 'Next turn old scope' }]);
    pending[0]!.finish([{ id: 3, label: 'Next turn old query' }]);
    await fixture.whenStable(); fixture.detectChanges();
    expect(overlay.querySelectorAll('[role="option"]')).toHaveLength(1);
    press(field, 'Enter');
    expect(go).toHaveBeenLastCalledWith({ tool: 'browser', taskId: 304 });
    type('code refunds');
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    fixture.componentRef.setInput('open', false); fixture.detectChanges();
    expect(pending[3]!.signal.aborted).toBe(true);
    pending[3]!.finish([]);
  });

  it('retains local results during a search error and retries the same task name', async () => {
    const { fixture, overlay } = palette();
    const search = vi.fn<PanelTaskSearch>().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue([{ id: 99, label: 'Checkout refunds' }]);
    fixture.componentRef.setInput('searchTasks', search); fixture.detectChanges(); await fixture.whenStable();
    const field = overlay.querySelector<HTMLInputElement>('input')!;
    field.value = 'brow checkout'; field.dispatchEvent(new Event('input')); fixture.detectChanges();
    expect(overlay.querySelectorAll('[role="option"]')).toHaveLength(1);
    await vi.waitFor(() => expect(overlay.querySelector<HTMLButtonElement>('.search-status button')).not.toBeNull());
    overlay.querySelector<HTMLButtonElement>('.search-status button')!.click(); fixture.detectChanges();
    await vi.waitFor(() => expect(overlay.querySelectorAll('[role="option"]')).toHaveLength(2));
    expect(search.mock.calls.map(args => args[0])).toEqual(['checkout', 'checkout']);
  });
});
