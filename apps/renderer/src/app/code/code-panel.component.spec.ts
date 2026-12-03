import { type ComponentFixture, TestBed } from '@angular/core/testing';
import type { CodePresentation, CodeSurfaceState, CodeTarget, ElevenexBridge } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { CodeFramePool } from './code-frame-pool.service';
import { CodePanelComponent } from './code-panel.component';

const target: CodeTarget = { scopeId: 'scope-a', taskId: 1 };
const loading: CodeSurfaceState = { taskId: 1, identity: 'a'.repeat(64), phase: 'loading', message: 'Opening task workspace…' };
const frameUrl = 'https://w-' + 'a'.repeat(32) + '.' + 'b'.repeat(32) + '.code.elevenex.invalid/';
const ready: CodeSurfaceState = { ...loading, frameUrl, phase: 'ready', message: 'Task connected' };

describe('Code panel launch and iframe focus handoff', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1064);
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  async function settle(fixture: ComponentFixture<CodePanelComponent>) { fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges(); await fixture.whenStable(); }
  function setup() {
    let publish!: (event: { target: CodeTarget; state: CodeSurfaceState }) => void;
    const layouts: (() => void)[] = [];
    const bridge = {
      platform: 'darwin' as const,
      onCodeChanged: vi.fn(listener => { publish = listener; return vi.fn(); }),
      codeOpen: vi.fn(async (selected: CodeTarget) => ({ ok: true as const, value: { ...loading, taskId: selected.taskId } })),
      codeRelease: vi.fn().mockResolvedValue(undefined),
      codePresent: vi.fn((_selected: CodeTarget, state: CodePresentation) => state.visible ? new Promise<void>(resolve => layouts.push(resolve)) : Promise.resolve()),
      codeFocus: vi.fn().mockResolvedValue(undefined),
      codeOpenFile: vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } }),
      codeAction: vi.fn().mockResolvedValue(undefined),
    } satisfies Partial<ElevenexBridge>;
    const mount = vi.fn((_url: string, container: HTMLElement) => {
      const frame = document.createElement('iframe');
      container.append(frame);
      return vi.fn(() => frame.remove());
    });
    TestBed.configureTestingModule({ providers: [{ provide: ELEVENEX_BRIDGE, useValue: bridge }, { provide: CodeFramePool, useValue: { mount } }] });
    const fixture = TestBed.createComponent(CodePanelComponent);
    fixture.componentRef.setInput('target', target); fixture.componentRef.setInput('active', true); fixture.componentRef.setInput('wide', true);
    return { fixture, bridge, layouts, publish: (state: CodeSurfaceState) => publish({ target, state }) };
  }
  it('keeps a real loading explanation until ready and offers one failed-launch recovery action', async () => {
    const { fixture, bridge, publish } = setup(); await settle(fixture);
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('h2')?.textContent).toContain('Opening your workspace');
    expect(root.querySelector('ex-progress-line')).not.toBeNull();
    expect(bridge.codePresent.mock.calls.some(([, state]) => state.visible)).toBe(false);
    publish({ ...loading, phase: 'failed', message: 'The connection stopped.' }); await settle(fixture);
    expect(root.querySelector('.launch-card [role="alert"]')?.textContent).toContain('The connection stopped.');
    expect([...root.querySelectorAll('button')].filter(button => button.textContent?.trim() === 'Try again')).toHaveLength(1);
  });
  it('focuses only after the current ready frame presentation is acknowledged, then releases it on teardown', async () => {
    const { fixture, bridge, publish, layouts } = setup(); await settle(fixture);
    publish(ready); await settle(fixture); fixture.componentInstance.focusEditor(); await settle(fixture);
    expect(bridge.codeFocus).not.toHaveBeenCalled(); expect(layouts).toHaveLength(1);
    const acknowledge = layouts.shift(); if (!acknowledge) throw new Error('Frame presentation was not requested.'); acknowledge(); await settle(fixture);
    expect(bridge.codeFocus).toHaveBeenCalledExactlyOnceWith(target, true);
    fixture.destroy(); expect(bridge.codePresent).toHaveBeenLastCalledWith(target, {visible:false,compact:false});
  });
  it('does not steal focus for an old task when a delayed layout acknowledgement arrives', async () => {
    const { fixture, bridge, publish, layouts } = setup(); await settle(fixture);
    publish(ready); await settle(fixture); fixture.componentInstance.focusEditor(); await settle(fixture);
    fixture.componentRef.setInput('target', { scopeId: 'scope-b', taskId: 2 }); await settle(fixture);
    const acknowledge = layouts.shift(); if (!acknowledge) throw new Error('Frame presentation was not requested.'); acknowledge(); await settle(fixture);
    expect(bridge.codeFocus).not.toHaveBeenCalled();
  });
  it('opens a Changes file after delayed presentation without taking focus back from later typing', async () => {
    const { fixture, bridge, publish, layouts } = setup();
    const file = { path: '/outside/notes%20.md', fromChanges: true } as const;
    fixture.componentRef.setInput('file', { ...target, file });
    await settle(fixture);
    expect(bridge.codeOpenFile).not.toHaveBeenCalled();
    const composer = document.createElement('textarea');
    document.body.append(composer);
    try {
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      publish(ready); await settle(fixture);
      layouts.shift()?.(); await settle(fixture);
      expect(bridge.codeOpenFile).toHaveBeenCalledExactlyOnceWith(target, file);
      expect(bridge.codeOpen).toHaveBeenCalledOnce();
      expect(bridge.codeFocus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(composer);
    } finally { composer.remove(); }
  });
  it('cancels a retry handoff when the user moves on, even through a second presentation', async () => {
    const { fixture, bridge, publish, layouts } = setup();
    await settle(fixture);
    fixture.componentInstance.retry();
    const elsewhere = document.createElement('button');
    document.body.append(elsewhere);
    try {
      elsewhere.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      elsewhere.focus();
      publish(ready); await settle(fixture);
      layouts.shift()?.(); await settle(fixture);
      fixture.componentInstance.measuredWidth.set(432); await settle(fixture);
      layouts.shift()?.(); await settle(fixture);
      expect(bridge.codeFocus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(elsewhere);
    } finally { elsewhere.remove(); }
  });
  it('keeps a pending handoff through element blurs and cancels it only when the window loses focus', async () => {
    const { fixture, bridge, publish, layouts } = setup(); await settle(fixture);
    publish(ready); await settle(fixture); fixture.componentInstance.focusEditor(); await settle(fixture);
    const control = document.createElement('button');
    document.body.append(control);
    try {
      // An element blur reaches the capture listener too, e.g. when a template
      // binds inert during rendering; it must not cancel or write state there.
      control.focus(); control.blur();
      layouts.shift()?.(); await settle(fixture);
      expect(bridge.codeFocus).toHaveBeenCalledExactlyOnceWith(target, true);
      bridge.codeFocus.mockClear();
      fixture.componentInstance.focusEditor();
      // The component listens on its document's view; dispatch there.
      document.defaultView!.dispatchEvent(new FocusEvent('blur'));
      fixture.componentInstance.measuredWidth.set(432); await settle(fixture);
      layouts.shift()?.(); await settle(fixture);
      expect(bridge.codeFocus).not.toHaveBeenCalled();
    } finally { control.remove(); }
  });
  it('reveals only after the current viewport and compact layout are acknowledged, ignoring interrupted replies', async () => {
    const { fixture, bridge, publish, layouts } = setup(); await settle(fixture);
    publish(ready); await settle(fixture);
    const old = layouts.shift();
    fixture.componentInstance.measuredWidth.set(432); fixture.componentInstance.layoutRevision.set(1); await settle(fixture);
    expect(bridge.codePresent).toHaveBeenLastCalledWith(target,{visible:true,compact:true,viewportWidth:432});
    expect(fixture.componentInstance.layoutReady()).toBe(false);
    old?.(); await settle(fixture);
    expect(fixture.componentInstance.layoutReady()).toBe(false);
    expect(fixture.componentInstance.frameLoading()).toBe(true);
    const compact = layouts.shift();
    fixture.componentInstance.measuredWidth.set(1064); fixture.componentInstance.layoutRevision.set(2); await settle(fixture);
    compact?.(); await settle(fixture);
    expect(fixture.componentInstance.layoutReady()).toBe(false);
    const expanded = layouts.shift(); if (!expanded) throw new Error('Expanded layout was not requested');
    expanded(); await settle(fixture);
    expect(fixture.componentInstance.layoutReady()).toBe(true);
    expect(fixture.componentInstance.frameLoading()).toBe(false);
    expect(TestBed.inject(CodeFramePool).mount).toHaveBeenCalledOnce();
  });
  it('retains accessible writing and reports an error if layout settlement fails', async () => {
    const { fixture, bridge, publish } = setup(); await settle(fixture);
    publish(ready); await settle(fixture);
    bridge.codePresent.mockRejectedValueOnce(new Error('Layout timed out'));
    fixture.componentInstance.layoutRevision.set(1); await settle(fixture);
    expect(fixture.componentInstance.layoutReady()).toBe(true);
    expect(fixture.componentInstance.store.error()).toContain('finish resizing');
    expect(fixture.componentInstance.frameLoading()).toBe(false);
    await settle(fixture);
    expect(fixture.nativeElement.querySelector('.frame-container').hidden).toBe(false);
    expect(fixture.nativeElement.querySelector('.frame-container').hasAttribute('inert')).toBe(false);
  });
  it('keeps an already presented frame uncovered during later layout changes', async () => {
    const { fixture, publish, layouts } = setup(); await settle(fixture);
    publish(ready); await settle(fixture);
    layouts.shift()?.(); await settle(fixture);
    fixture.componentInstance.measuredWidth.set(432); await settle(fixture);
    expect(layouts).toHaveLength(1);
    expect(fixture.componentInstance.frameLoading()).toBe(false);
    expect(fixture.nativeElement.querySelector('.frame-container.loading')).toBeNull();
    expect(fixture.componentInstance.launching()).toBe(false);
  });
  it('applies only the final compact-mode change after a live panel drag', async () => {
    const { fixture, bridge, publish, layouts } = setup(); await settle(fixture);
    publish(ready); await settle(fixture);
    layouts.shift()?.(); await settle(fixture);
    bridge.codePresent.mockClear();
    fixture.componentRef.setInput('panelResizing', true); await settle(fixture);
    for (const width of [590, 610, 480]) {
      fixture.componentInstance.measuredWidth.set(width); await settle(fixture);
    }
    expect(bridge.codePresent).not.toHaveBeenCalled();
    fixture.componentRef.setInput('panelResizing', false); await settle(fixture);
    expect(bridge.codePresent).toHaveBeenCalledExactlyOnceWith(target, { visible: true, compact: true });
    expect(TestBed.inject(CodeFramePool).mount).toHaveBeenCalledOnce();
  });
  it('restores splitter focus after a passive editor layout unless the user continues interacting', async () => {
    const { fixture, publish, layouts } = setup(); await settle(fixture);
    publish(ready); await settle(fixture);
    layouts.shift()?.(); await settle(fixture);
    const root: HTMLElement = fixture.nativeElement;
    const splitter = document.createElement('div');
    splitter.tabIndex = 0;
    splitter.setAttribute('role', 'separator');
    splitter.setAttribute('aria-controls', 'side-panel');
    root.prepend(splitter);
    const iframe = document.createElement('iframe');
    root.querySelector('.frame-container')?.append(iframe);
    splitter.focus();
    fixture.componentInstance.measuredWidth.set(440); await settle(fixture);
    iframe.focus();
    expect(document.activeElement).toBe(iframe);
    layouts.shift()?.(); await settle(fixture);
    expect(document.activeElement).toBe(splitter);

    fixture.componentInstance.measuredWidth.set(640); await settle(fixture);
    splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    iframe.focus();
    layouts.shift()?.(); await settle(fixture);
    expect(document.activeElement).toBe(iframe);
  });
  it('keeps the mounted frame and its focus when status or open replies change without changing the resource', async () => {
    const { fixture, publish } = setup(); await settle(fixture);
    const pool = TestBed.inject(CodeFramePool);
    publish({...ready,frameUrl}); await settle(fixture);
    publish({...ready,frameUrl,branch:'renamed'}); await settle(fixture);
    expect(pool.mount).toHaveBeenCalledOnce();
  });
  it('keeps its frame mounted but disables platform actions during the inert closing slide', async () => {
    const {fixture,bridge,publish}=setup(); await settle(fixture); publish(ready); await settle(fixture);
    const pool = TestBed.inject(CodeFramePool);
    const park = vi.mocked(pool.mount).mock.results[0]?.value;
    fixture.componentRef.setInput('retained',true);
    fixture.componentRef.setInput('active',false); await settle(fixture);
    expect(fixture.nativeElement.querySelector('.frame-container').hidden).toBe(false);
    expect(pool.mount).toHaveBeenCalledOnce(); expect(park).not.toHaveBeenCalled();
    expect(bridge.codePresent).toHaveBeenLastCalledWith(target,{visible:false,compact:false});
    await fixture.componentInstance.runAction('save');
    expect(bridge.codeAction).not.toHaveBeenCalled();
    fixture.componentRef.setInput('retained',false); await settle(fixture);
    expect(fixture.nativeElement.querySelector('.frame-container').hidden).toBe(true);
    expect(park).toHaveBeenCalledOnce();
  });
  it('covers startup paints and input until the skinned frame is presented, keeping the same mount', async () => {
    const { fixture, publish, layouts } = setup(); await settle(fixture);
    publish({ ...loading, frameUrl }); await settle(fixture);
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.launch-card')).toBeNull();
    expect(root.querySelector('.frame-container')?.hasAttribute('hidden')).toBe(false);
    expect(root.querySelector('ex-progress-line')).not.toBeNull();
    expect(root.querySelector('.frame-container.loading[inert]')).not.toBeNull();
    publish(ready); await settle(fixture);
    expect(root.querySelector('.frame-container.loading[inert]')).not.toBeNull();
    expect(fixture.componentInstance.launching()).toBe(true);
    expect(root.getAttribute('aria-busy')).toBe('true');
    expect(root.querySelector('ex-progress-line')?.closest('ex-fold')?.classList.contains('open')).toBe(true);
    const acknowledge = layouts.shift(); if (!acknowledge) throw new Error('Frame presentation was not requested.');
    acknowledge(); await settle(fixture);
    expect(fixture.componentInstance.launching()).toBe(false);
    expect(root.getAttribute('aria-busy')).toBe('false');
    expect(root.querySelector('ex-progress-line')?.closest('ex-fold')?.classList.contains('open')).toBe(false);
    expect(root.querySelector('.frame-container.loading')).toBeNull();
    expect(root.querySelector('.frame-container')?.hasAttribute('inert')).toBe(false);
    expect(TestBed.inject(CodeFramePool).mount).toHaveBeenCalledOnce();
    publish({ ...loading, frameUrl }); await settle(fixture);
    expect(root.querySelector('.frame-container.loading[inert]')).not.toBeNull();
  });
  it('opens without a native size minimum and never replaces a retained iframe with an Expand prompt', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(0);
    const { fixture, bridge, publish } = setup(); await settle(fixture);
    expect(bridge.codeOpen).toHaveBeenCalledOnce();
    publish(ready); await settle(fixture);
    for (const value of [0, 180, 319, 432]) {
      width.mockReturnValue(value);
      fixture.componentInstance.measuredWidth.set(value);
      await settle(fixture);
      expect(fixture.nativeElement.querySelector('.launch-card')).toBeNull();
      expect(fixture.nativeElement.querySelector('.frame-container').hidden).toBe(false);
    }
    expect(TestBed.inject(CodeFramePool).mount).toHaveBeenCalledOnce();
    expect(bridge.codeOpen).toHaveBeenCalledOnce();
  });
  it('reopens the same task after selection was cleared without waiting for a size change', async () => {
    const { fixture, bridge, publish } = setup(); await settle(fixture);
    publish(ready); await settle(fixture);
    fixture.componentRef.setInput('target', null); await settle(fixture);
    fixture.componentRef.setInput('target', target); await settle(fixture);
    expect(bridge.codeOpen).toHaveBeenCalledTimes(2);
  });
  it('offers a local Back action when browsing over an open file, including while offline', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(432);
    const {fixture,bridge,publish}=setup(); await settle(fixture);
    publish({...ready,filesOpen:true,hasEditors:true}); await settle(fixture);
    expect(fixture.componentInstance.browseLabel()).toBe('Back to editor · Esc');
    fixture.componentRef.setInput('connected',false); await settle(fixture);
    await fixture.componentInstance.runAction('dismiss-files');
    expect(bridge.codeAction).toHaveBeenLastCalledWith(target,'dismiss-files');
    publish({...ready,filesOpen:true,hasEditors:false}); await settle(fixture);
    expect(fixture.componentInstance.browseLabel()).toContain('Browse files');
  });
  it('opens at side-panel width, offers direct file/search actions and retains it through expansion', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(424);
    const { fixture, bridge, publish, layouts } = setup();
    fixture.componentRef.setInput('wide', false); await settle(fixture);
    expect(bridge.codeOpen).toHaveBeenCalledExactlyOnceWith(target);
    publish(ready); await settle(fixture);
    const acknowledge = layouts.shift(); if (!acknowledge) throw new Error('Compact layout missing'); acknowledge(); await settle(fixture);
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('h2')).toBeNull();
    expect(root.querySelector('header')).toBeNull();
    await fixture.componentInstance.runAction('browse-files'); await settle(fixture);
    expect(bridge.codeAction).toHaveBeenLastCalledWith(target, 'browse-files');
    await fixture.componentInstance.runAction('find-file'); await settle(fixture);
    expect(bridge.codeAction).toHaveBeenLastCalledWith(target, 'find-file');
    await fixture.componentInstance.runAction('search-text'); await settle(fixture);
    expect(bridge.codeAction).toHaveBeenLastCalledWith(target, 'search-text');
    const frame = root.querySelector('iframe');
    expect(frame).not.toBeNull();
    width.mockReturnValue(1064);
    fixture.componentInstance.measuredWidth.set(1064);
    fixture.componentRef.setInput('wide', true); await settle(fixture);
    layouts.shift()?.(); await settle(fixture);
    expect(root.querySelector('iframe')).toBe(frame);
    width.mockReturnValue(424);
    fixture.componentInstance.measuredWidth.set(424);
    fixture.componentRef.setInput('wide', false); await settle(fixture);
    layouts.shift()?.(); await settle(fixture);
    expect(root.querySelector('iframe')).toBe(frame);
    expect(bridge.codeFocus).not.toHaveBeenCalled();
    expect(bridge.codeRelease).not.toHaveBeenCalled();
    expect(bridge.codeOpen).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('active', false); await settle(fixture);
    expect(bridge.codePresent).toHaveBeenLastCalledWith(target, {visible:false,compact:true});
    const calls = bridge.codeAction.mock.calls.length;
    await fixture.componentInstance.runAction('save');
    expect(bridge.codeAction.mock.calls).toHaveLength(calls);
  });
});
