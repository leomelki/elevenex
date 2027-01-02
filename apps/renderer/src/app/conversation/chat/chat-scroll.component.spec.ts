import { Component } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatScrollComponent } from "./chat-scroll.component";
import { MessageComponent } from "./message.component";
@Component({
  selector: "ex-scroll-test",
  imports: [ChatScrollComponent, MessageComponent],
  template:
    '<ex-chat-scroll [startAtEnd]="false"><ex-message role="user" messageId="first">Explain this behavior</ex-message><p>A long reply</p></ex-chat-scroll>',
})
class ScrollTestComponent {}

describe("ChatScroll resource ownership", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("disconnects owned observers and cancels scheduled work when the chat closes", async () => {
    const resizeDisconnectors: ReturnType<typeof vi.fn>[] = [];
    const mutationDisconnected = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly disconnect = vi.fn();
        constructor() {
          resizeDisconnectors.push(this.disconnect);
        }
        observe(): void {}
      },
    );
    vi.stubGlobal(
      "MutationObserver",
      class {
        observe(): void {}
        disconnect(): void {
          mutationDisconnected();
        }
      },
    );
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    await TestBed.configureTestingModule({
      imports: [ScrollTestComponent],
    }).compileComponents();
    const fixture = TestBed.createComponent(ScrollTestComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.destroy();
    expect(resizeDisconnectors.length).toBeGreaterThan(0);
    for (const disconnect of resizeDisconnectors)
      expect(disconnect).toHaveBeenCalledOnce();
    expect(mutationDisconnected).toHaveBeenCalledOnce();
  });
});

describe("ChatScroll return to bottom", () => {
  let reduced = false;
  const resizeCallbacks: (() => void)[] = [];

  beforeEach(() => {
    reduced = false;
    resizeCallbacks.length = 0;
    vi.stubGlobal("matchMedia", () => ({
      get matches() { return reduced; },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal("ResizeObserver", class implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(() => callback([], this));
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function setup() {
    await TestBed.configureTestingModule({ imports: [ChatScrollComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ChatScrollComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const viewport = fixture.componentInstance.viewport().nativeElement;
    const dimensions = { height: 1200, viewport: 400 };
    Object.defineProperties(viewport, {
      scrollHeight: { get: () => dimensions.height },
      clientHeight: { get: () => dimensions.viewport },
    });
    const scrollTo = vi.fn();
    viewport.scrollTo = scrollTo;
    const moveTo = (top: number) => {
      viewport.scrollTop = top;
      viewport.dispatchEvent(new Event("scroll"));
      fixture.detectChanges();
    };
    moveTo(800);
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('.return-button');
    const control: HTMLElement = fixture.nativeElement.querySelector('.return');
    return { fixture, viewport, dimensions, scrollTo, moveTo, button, control };
  }

  it("offers a return without new content and keeps it stable through smooth travel", async () => {
    const { fixture, viewport, scrollTo, moveTo, button, control } = await setup();
    expect(control.hasAttribute("inert")).toBe(true);
    moveTo(200);
    expect(control.hasAttribute("inert")).toBe(false);
    expect(button.textContent?.trim()).toBe("");
    expect(button.getAttribute("aria-label")).toBe("Scroll to bottom");
    expect(fixture.componentInstance.unread()).toBe(false);

    button.focus();
    button.click();
    fixture.detectChanges();
    expect(scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: "smooth" });
    expect(document.activeElement).toBe(viewport);
    expect(control.classList.contains("visible")).toBe(true);
    moveTo(500);
    expect(control.classList.contains("visible")).toBe(true);
    moveTo(800);
    expect(control.hasAttribute("inert")).toBe(true);
    expect(control.getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).toBe(viewport);
  });

  it("preserves reading position on growth, clears unread at the end, and resumes following", async () => {
    const { fixture, viewport, dimensions, moveTo, button, control } = await setup();
    moveTo(200);
    dimensions.height = 1400;
    // Exercise the owned content observer rather than calling private measurement.
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    fixture.detectChanges();
    expect(viewport.scrollTop).toBe(200);
    expect(fixture.componentInstance.unread()).toBe(true);
    expect(button.getAttribute("aria-label")).toBe("New messages. Scroll to bottom");
    expect(button.querySelector(".unread-dot")).not.toBeNull();
    expect(control.hasAttribute("inert")).toBe(false);
    moveTo(1000);
    expect(fixture.componentInstance.unread()).toBe(false);
    dimensions.height = 1600;
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    expect(viewport.scrollTop).toBe(1600);
  });

  it('lets a reader stay just above the tail when live output grows', async () => {
    const { fixture, viewport, dimensions, moveTo } = await setup();
    moveTo(783);
    expect(fixture.componentInstance.atEnd()).toBe(true);
    dimensions.height += 150;
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    expect(viewport.scrollTop).toBe(783);
    expect(fixture.componentInstance.atEnd()).toBe(false);
  });

  it.each(['transcript', 'composer'])('keeps following when a delayed bottom scroll event overlaps %s growth', async (source) => {
    const { fixture, viewport, dimensions, moveTo } = await setup();
    let top = 800;
    Object.defineProperty(viewport, 'scrollTop', {
      get: () => top,
      set: (value: number) => { top = Math.min(value, dimensions.height - dimensions.viewport); },
    });
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);

    if (source === 'transcript') dimensions.height += 150;
    else dimensions.viewport -= 150;
    // The native event belongs to the previous layout's bottom write.
    moveTo(800);
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    expect(viewport.scrollTop).toBe(950);
    expect(fixture.componentInstance.atEnd()).toBe(true);
    expect(fixture.componentInstance.unread()).toBe(false);

    // A transitioning row can briefly restore the offset from just before
    // the latest automatic bottom write.
    dimensions.height -= 40;
    moveTo(800);
    await new Promise(requestAnimationFrame);
    expect(viewport.scrollTop).toBe(910);
    expect(fixture.componentInstance.atEnd()).toBe(true);

    // A message arrives below while a row above it grows, and the browser keeps
    // what was read in place.
    dimensions.height += 160;
    moveTo(1058);
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    expect(viewport.scrollTop).toBe(1070);
    expect(fixture.componentInstance.atEnd()).toBe(true);
    dimensions.height -= 160;
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);

    dimensions.height += 120;
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -80 }));
    moveTo(870);
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    expect(viewport.scrollTop).toBe(870);
    expect(fixture.componentInstance.atEnd()).toBe(false);
  });

  it('keeps the tail visible on viewport-only resize without marking a reader’s messages unread', async () => {
    const { fixture, viewport, dimensions, moveTo } = await setup();
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    moveTo(800);
    dimensions.viewport = 300;
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    expect(viewport.scrollTop).toBe(1200);
    expect(fixture.componentInstance.atEnd()).toBe(true);
    expect(fixture.componentInstance.unread()).toBe(false);
    moveTo(200);
    dimensions.viewport = 250;
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    expect(viewport.scrollTop).toBe(200);
    expect(fixture.componentInstance.atEnd()).toBe(false);
    expect(fixture.componentInstance.unread()).toBe(false);
  });

  it('does not chain collapsed pages and evict the reply from an overflowing viewport', async () => {
    const { fixture, viewport, moveTo } = await setup();
    moveTo(40);
    const requests = vi.fn(() => fixture.componentRef.setInput('historyLoading', true));
    fixture.componentInstance.historyRequested.subscribe(requests);
    fixture.componentRef.setInput('historyBefore', true);
    fixture.detectChanges();
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame); fixture.detectChanges();
    expect(requests).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    // A page of hidden work changes the window but adds no visible height.
    fixture.componentRef.setInput('historyLoading', false);
    fixture.componentRef.setInput('historyRevision', 1);
    fixture.detectChanges();
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame); fixture.detectChanges();
    expect(viewport.scrollTop).toBe(40);
    expect(requests).toHaveBeenCalledTimes(1);
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
  });

  it('leaves the bounded window intact while scrolling within the loaded history', async () => {
    const { fixture, viewport, moveTo } = await setup();
    fixture.componentRef.setInput('initialHistoryPrefetch', false);
    fixture.componentRef.setInput('historyBefore', true);
    fixture.detectChanges();
    const requests = vi.fn();
    fixture.componentInstance.historyRequested.subscribe(requests);

    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    moveTo(180);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(requests).not.toHaveBeenCalled();

    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    moveTo(60);
    await vi.waitFor(() => expect(requests).toHaveBeenCalledExactlyOnceWith({ direction: 'before', source: 'reader' }));
  });

  it('stops automatic filling when a short collapsed page adds no visible height', async () => {
    const { fixture, viewport, dimensions, moveTo } = await setup();
    dimensions.height = 400;
    Object.defineProperty(viewport, 'scrollTop', { configurable: true, get: () => 0, set: () => {} });
    moveTo(0);
    const requests = vi.fn(() => fixture.componentRef.setInput('historyLoading', true));
    fixture.componentInstance.historyRequested.subscribe(requests);
    fixture.componentRef.setInput('historyBefore', true);
    fixture.detectChanges();
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame); fixture.detectChanges();
    expect(requests).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('historyLoading', false);
    fixture.componentRef.setInput('historyRevision', 1);
    fixture.detectChanges();
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame); fixture.detectChanges();
    expect(requests).toHaveBeenCalledTimes(1);
  });

  it('waits for reader intent before paging an underfull normal window', async () => {
    const { fixture, viewport, dimensions, moveTo } = await setup();
    dimensions.height = 300;
    Object.defineProperty(viewport, 'scrollTop', { configurable: true, get: () => 0, set: () => {} });
    moveTo(0);
    const requests = vi.fn();
    fixture.componentInstance.historyRequested.subscribe(requests);
    fixture.componentRef.setInput('initialHistoryPrefetch', false);
    fixture.componentRef.setInput('historyBefore', true);
    fixture.detectChanges();
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame); fixture.detectChanges();
    expect(requests).not.toHaveBeenCalled();
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -60 }));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledExactlyOnceWith({ direction: 'before', source: 'reader' }));
  });

  it('lets a reader page up when a short window barely overflows', async () => {
    const { fixture, viewport, dimensions, moveTo } = await setup();
    dimensions.height = dimensions.viewport + 20;
    fixture.componentRef.setInput('historyBefore', true);
    moveTo(0);
    const requests = vi.fn();
    fixture.componentInstance.historyRequested.subscribe(requests);
    await new Promise(requestAnimationFrame);
    expect(requests).not.toHaveBeenCalled();
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -80 }));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledExactlyOnceWith({ direction: 'before', source: 'reader' }));
  });

  it('navigates to a retained reply when its user message is outside the window', async () => {
    const { fixture, scrollTo } = await setup();
    reduced = true;
    const reply = document.createElement('div');
    reply.setAttribute('data-chat-anchor', 'partial:reply');
    fixture.componentInstance.content().nativeElement.append(reply);
    fixture.componentInstance.scrollToMessage('partial');
    expect(scrollTo).toHaveBeenCalledOnce();
  });

  it('measures structural anchors without scheduling a frame for unchanged inline geometry', async () => {
    const { fixture, viewport } = await setup();
    const reply = document.createElement('div');
    reply.setAttribute('data-chat-anchor', 'reply');
    fixture.componentInstance.content().nativeElement.append(reply);
    await Promise.resolve();
    await new Promise(requestAnimationFrame);

    const measure = vi.spyOn(viewport, 'getBoundingClientRect');
    const row = document.createElement('div');
    row.setAttribute('data-chat-row', 'reply-text');
    reply.append(row);
    await Promise.resolve();
    await new Promise(requestAnimationFrame);
    expect(measure).toHaveBeenCalled();

    measure.mockClear();
    row.append(document.createElement('span'));
    await Promise.resolve();
    await new Promise(requestAnimationFrame);
    expect(measure).not.toHaveBeenCalled();
  });

  it('only pages in the scroll direction and cancels an older read on reversal', async () => {
    const { fixture, viewport, dimensions, moveTo } = await setup();
    const chat = fixture.componentInstance;
    const requests = vi.fn();
    requests.mockImplementation(() => fixture.componentRef.setInput('historyLoading', true));
    const cancelled = vi.fn(() => fixture.componentRef.setInput('historyLoading', false));
    chat.historyRequested.subscribe(requests);
    chat.historyCancelled.subscribe(cancelled);
    dimensions.height = 500;
    fixture.componentRef.setInput('initialHistoryPrefetch', false);
    fixture.componentRef.setInput('historyBefore', true);
    fixture.componentRef.setInput('historyAfter', true);
    moveTo(50); // Both edges are equally close.
    const wheel = async (deltaY: number, count: number) => {
      viewport.dispatchEvent(new WheelEvent('wheel', { deltaY }));
      await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(count));
      fixture.detectChanges();
    };
    await wheel(-100, 1);
    expect(requests.mock.calls.map(args => args[0])).toEqual([{ direction: 'before', source: 'reader' }]);
    await wheel(100, 2);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(requests.mock.calls.map(args => args[0])).toEqual([
      { direction: 'before', source: 'reader' }, { direction: 'following', source: 'reader' },
    ]);
  });

  it('keeps wheel input within scrollable tool evidence until it reaches its edge', async () => {
    const { fixture, viewport, moveTo } = await setup();
    fixture.componentRef.setInput('initialHistoryPrefetch', false);
    fixture.componentRef.setInput('historyBefore', true);
    moveTo(40);
    const requests = vi.fn();
    fixture.componentInstance.historyRequested.subscribe(requests);
    const evidence = document.createElement('pre');
    evidence.style.overflowY = 'auto';
    Object.defineProperties(evidence, { scrollHeight: { value: 400 }, clientHeight: { value: 100 } });
    fixture.componentInstance.content().nativeElement.append(evidence);
    evidence.scrollTop = 50;
    const wheelUp = async () => {
      evidence.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 }));
      await new Promise(requestAnimationFrame);
    };
    await wheelUp();
    expect(requests).not.toHaveBeenCalled();
    evidence.scrollTop = 0;
    await wheelUp();
    await vi.waitFor(() => expect(requests).toHaveBeenCalledExactlyOnceWith({ direction: 'before', source: 'reader' }));
    expect(viewport.scrollTop).toBe(40);
  });

  for (const reading of [false, true]) it(`prefetches older history without ${reading ? 'overriding a reader who scrolls during the request' : 'dropping end following when the partial turn is replaced'}`, async () => {
    const { fixture, viewport, dimensions, moveTo } = await setup();
    dimensions.height = 400;
    let top = 0;
    // Match Chromium's clamping, including the short-tail prefetch threshold.
    Object.defineProperty(viewport, 'scrollTop', { configurable: true,
      get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, dimensions.height - dimensions.viewport)); } });
    moveTo(0);
    const requests = vi.fn(() => fixture.componentRef.setInput('historyLoading', true));
    fixture.componentInstance.historyRequested.subscribe(requests);
    fixture.componentRef.setInput('historyBefore', true);
    fixture.detectChanges();
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    fixture.detectChanges();
    expect(requests).toHaveBeenCalledExactlyOnceWith({ direction: 'before', source: 'prefetch' });
    expect(fixture.componentInstance.atEnd()).toBe(true);
    if (reading) { dimensions.height = 600; moveTo(40); }
    // The original partial turn has no retained DOM anchor after its prompt
    // arrives. Follow the end only if the reader has not taken ownership.
    dimensions.height = 716;
    fixture.componentRef.setInput('historyBefore', false);
    fixture.componentRef.setInput('historyLoading', false);
    fixture.componentRef.setInput('historyRevision', 1);
    fixture.detectChanges();
    expect(viewport.scrollTop).toBe(reading ? 40 : 316);
    expect(fixture.componentInstance.atEnd()).toBe(!reading);
  });

  it("jumps directly with reduced motion and reconciles a viewport that no longer overflows", async () => {
    const { fixture, viewport, dimensions, scrollTo, moveTo, button, control } = await setup();
    moveTo(200);
    reduced = true;
    button.click();
    fixture.detectChanges();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(viewport.scrollTop).toBe(1200);
    expect(control.hasAttribute("inert")).toBe(true);
    moveTo(200);
    dimensions.viewport = 1200;
    for (const callback of resizeCallbacks) callback();
    await new Promise(requestAnimationFrame);
    fixture.detectChanges();
    expect(control.hasAttribute("inert")).toBe(true);
  });
});
