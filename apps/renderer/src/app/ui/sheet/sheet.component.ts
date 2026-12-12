import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, contentChildren, inject, input, output, signal, viewChild, viewChildren } from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import { ModalLayerComponent } from './modal-layer.component';
import { SheetSectionDirective, type SheetSection } from './sheet-section.directive';

/** Chromium can discard the wheel delta that interrupts a CSSOM smooth scroll.
 * Take over just that vertical step when the sheet itself would scroll. */
function interruptedWheelTop(scroll: HTMLElement, event: WheelEvent): number | undefined {
  if (!event.cancelable || event.defaultPrevented || event.deltaX || !event.deltaY) return;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  for (const node of event.composedPath()) {
    if (node === scroll) break;
    if (!(node instanceof HTMLElement)) continue;
    if (node.isContentEditable || node.matches('input, textarea, select')) return;
    if (node.scrollHeight > node.clientHeight && ['auto', 'scroll'].includes(getComputedStyle(node).overflowY)) return;
  }
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? scroll.clientHeight
    : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
  const current = scroll.scrollTop;
  const top = Math.max(0, Math.min(scroll.scrollHeight - scroll.clientHeight, current + event.deltaY * unit));
  return top === current ? undefined : top;
}

@Component({
  selector: 'ex-sheet',
  imports: [NgTemplateOutlet, ModalLayerComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './sheet.component.html',
  styleUrl: './sheet.component.css',
})
export class SheetComponent {
  readonly open = input(false);
  readonly label = input('Settings');
  readonly section = input<string>();
  readonly sections = input<readonly SheetSection[]>([]);
  readonly page = input<string>();
  readonly closeRequested = output<void>();
  readonly sectionChanged = output<string>();
  private readonly projectedSections = contentChildren(SheetSectionDirective);
  protected readonly items = computed<readonly SheetSection[]>(() => this.sections().length ? this.sections() : this.projectedSections().map(section => ({
    id: section.id(), label: section.label(), icon: section.icon(), count: section.count(), content: section.content,
  })));
  protected readonly active = signal<string | undefined>(undefined);
  protected readonly resizing = signal(false);
  protected readonly listThumb = signal<{ top: number; width: number; height: number } | undefined>(undefined);
  protected readonly tabThumb = signal<{ left: number; width: number } | undefined>(undefined);
  private readonly scroll = viewChild<ElementRef<HTMLElement>>('scroll');
  private readonly sectionPanels = viewChildren<ElementRef<HTMLElement>>('sectionPanel');
  private readonly tabs = viewChild<ElementRef<HTMLElement>>('tabs');
  private readonly list = viewChild<ElementRef<HTMLElement>>('list');
  private observer?: ResizeObserver;
  private observedScroll?: HTMLElement;
  private pageAnimation?: Animation;
  private locked = false;
  private readonly scrollingToSection = signal(false);
  private initialKey = '';
  private resizeFrame?: number;
  private lastPage?: string;

  constructor() {
    afterRenderEffect(onCleanup => {
      const scroll = this.scroll()?.nativeElement;
      if (!scroll || !this.open() || !this.items().length) return;
      const listeners = new AbortController();
      const options = { passive: true, signal: listeners.signal };
      const navigating = this.scrollingToSection();
      const unlock = (event: Event) => {
        this.locked = false;
        if (this.scrollingToSection()) {
          this.scrollingToSection.set(false);
          const top = navigating && event instanceof WheelEvent ? interruptedWheelTop(scroll, event) : undefined;
          if (top !== undefined) event.preventDefault();
          scroll.scrollTo({ top: top ?? scroll.scrollTop, behavior: 'instant' });
          this.trackSection(scroll);
        }
      };
      // Ordinary wheel and touch input stay on the browser's native scrolling path.
      scroll.addEventListener('wheel', unlock, { ...options, passive: !navigating });
      for (const event of ['touchstart', 'mousedown', 'keydown']) scroll.addEventListener(event, unlock, options);
      scroll.addEventListener('scroll', () => this.trackSection(scroll), options);
      scroll.addEventListener('scrollend', () => this.scrollingToSection.set(false), options);
      onCleanup(() => listeners.abort());
    });
    afterRenderEffect(() => {
      const scroll = this.scroll()?.nativeElement;
      const sections = this.items();
      if (!this.open() || !scroll) {
        this.initialKey = '';
        this.scrollingToSection.set(false);
        this.observer?.disconnect();
        this.observedScroll = undefined;
        this.pageAnimation?.cancel();
        cancelAnimationFrame(this.resizeFrame ?? 0);
        return;
      }
      const page = this.page();
      if (!sections.length) {
        if (page !== this.lastPage && this.lastPage !== undefined && !this.reduced() && scroll.animate) {
          this.pageAnimation?.cancel();
          this.pageAnimation = scroll.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.16,1,.3,1)' });
        }
        this.lastPage = page;
        return;
      }
      const key = this.section() ?? sections[0]!.id;
      if (this.initialKey !== key) {
        this.initialKey = key;
        if (key === sections[0]!.id) {
          scroll.scrollTop = 0;
          this.active.set(key);
          this.locked = false;
        } else this.go(key, true);
      }
      this.active();
      this.measure();
      if (typeof ResizeObserver !== 'undefined' && this.observedScroll !== scroll) {
        this.observer?.disconnect();
        this.observedScroll = scroll;
        this.observer = new ResizeObserver(() => {
          cancelAnimationFrame(this.resizeFrame ?? 0);
          this.resizing.set(true);
          this.measure();
          this.resizeFrame = requestAnimationFrame(() => this.resizing.set(false));
        });
        this.observer.observe(scroll);
        if (this.list()) this.observer.observe(this.list()!.nativeElement);
      }
    });
    inject(DestroyRef).onDestroy(() => {
      this.observer?.disconnect();
      this.pageAnimation?.cancel();
      cancelAnimationFrame(this.resizeFrame ?? 0);
    });
  }

  protected go(id: string, instant = false): void {
    const scroll = this.scroll()?.nativeElement;
    const element = this.sectionPanels().find(panel => panel.nativeElement.dataset['sheetSec'] === id)?.nativeElement;
    if (!scroll || !element) return;
    this.active.set(id);
    this.sectionChanged.emit(id);
    this.locked = true;
    const top = Math.max(0, Math.min(element.offsetTop - this.tabsHeight() - 8, scroll.scrollHeight - scroll.clientHeight));
    const smooth = !instant && !this.reduced() && typeof scroll.scrollTo === 'function' && Math.abs(scroll.scrollTop - top) > 1;
    this.scrollingToSection.set(smooth);
    if (smooth) scroll.scrollTo({ top, behavior: 'smooth' });
    else scroll.scrollTop = top;
  }

  private trackSection(scroll: HTMLElement): void {
    const panels = this.sectionPanels();
    if (this.locked || !panels.length) return;
    const top = scroll.scrollTop;
    let panel = panels[0]!;
    if (top > 0 && top + scroll.clientHeight >= scroll.scrollHeight - 4) {
      panel = panels[panels.length - 1]!;
    } else {
      const readingTop = top + this.tabsHeight() + 40;
      for (const next of panels) {
        if (next.nativeElement.offsetTop > readingTop) break;
        panel = next;
      }
    }
    const active = panel.nativeElement.dataset['sheetSec'];
    if (active !== undefined && active !== this.active()) {
      this.active.set(active);
      this.sectionChanged.emit(active);
    }
  }

  protected tabKey(event: KeyboardEvent, index: number): void {
    const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!direction && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    event.stopPropagation();
    const items = this.items();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + direction + items.length) % items.length;
    const item = items[next];
    if (!item) return;
    this.go(item.id);
    this.tabs()?.nativeElement.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
  }

  private tabsHeight(): number { return this.tabs()?.nativeElement.offsetHeight ?? 0; }
  private reduced(): boolean { return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches; }
  private measure(): void {
    const listItem = this.list()?.nativeElement.querySelector<HTMLElement>('[aria-current="true"]');
    const tab = this.tabs()?.nativeElement.querySelector<HTMLElement>('[aria-current="true"]');
    if (listItem) this.listThumb.set({ top: listItem.offsetTop, width: listItem.offsetWidth, height: listItem.offsetHeight });
    if (tab) this.tabThumb.set({ left: tab.offsetLeft, width: tab.offsetWidth });
  }
}
