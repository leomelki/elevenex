import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, inject, input, signal, viewChild,
} from '@angular/core';
import { IconComponent } from '../../ui';
import { PhoneNavigation, type PagePosition } from './phone-navigation';

@Component({
  selector: 'ex-phone-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { '(focusin)': 'focused($event)', '(input)': 'writing($event)', '(select)': 'writing($event)', '(focusout)': 'writing($event)' },
  templateUrl: './phone-page.component.html',
  styleUrl: './phone-page.component.css',
})
export class PhonePageComponent {
  readonly title = input.required<string>();
  readonly project = input('');
  readonly subtitle = input('');
  readonly latest = input(false);
  protected readonly nav = inject(PhoneNavigation);
  private readonly path = this.nav.key();
  private readonly main = viewChild.required<ElementRef<HTMLElement>>('main');
  private readonly content = viewChild.required<ElementRef<HTMLElement>>('content');
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private focusKey?: string;
  private range?: PagePosition['range'];
  private target?: number;
  private follow = false;
  readonly away = signal(false);

  constructor() {
    const destroy = inject(DestroyRef);
    afterNextRender(() => {
      const area = this.main().nativeElement;
      const saved = this.nav.position(this.path);
      this.follow = this.latest() && (!saved || !!saved.bottom);
      this.target = this.follow ? undefined : saved?.top;
      this.focusKey = saved?.focus;
      let focus = saved?.focus;
      let pending: MutationObserver | undefined;
      const restoreFocus = () => {
        if (destroy.destroyed || this.nav.key() !== this.path || !focus || area.ownerDocument.activeElement !== area) {
          pending?.disconnect();
          return;
        }
        const field = Array.from(this.root.querySelectorAll<HTMLElement>('[data-focus]')).find(el => el.dataset['focus'] === focus);
        if (field && !field.matches(':disabled')) {
          pending?.disconnect();
          focus = undefined;
          field.focus({ preventScroll: true });
          if (field instanceof HTMLTextAreaElement && saved?.range) field.setSelectionRange(...saved.range);
        }
      };
      const layout = () => {
        if (destroy.destroyed || this.nav.key() !== this.path) return;
        if (this.follow) area.scrollTop = area.scrollHeight;
        else if (this.target !== undefined) {
          area.scrollTop = this.target;
          if (Math.abs(area.scrollTop - this.target) <= 1) this.target = undefined;
        }
        this.measure();
      };
      if (this.nav.motion() !== 'still' || focus) area.focus({ preventScroll: true });
      layout();
      restoreFocus();
      if (focus) {
        // A late list can fill a container without changing its size.
        pending = new MutationObserver(restoreFocus);
        pending.observe(this.root, { childList: true, subtree: true, attributeFilter: ['disabled', 'data-focus'] });
      }
      const observer = new ResizeObserver(layout);
      observer.observe(area);
      observer.observe(this.content().nativeElement);
      const takeOver = () => { this.target = undefined; focus = undefined; pending?.disconnect(); };
      const options = { passive: true };
      this.root.addEventListener('pointerdown', takeOver, options);
      area.addEventListener('wheel', takeOver, options);
      this.root.addEventListener('keydown', takeOver);
      destroy.onDestroy(() => {
        observer.disconnect();
        pending?.disconnect();
        this.root.removeEventListener('pointerdown', takeOver);
        area.removeEventListener('wheel', takeOver);
        this.root.removeEventListener('keydown', takeOver);
      });
    });
  }

  protected focused(event: FocusEvent): void {
    const el = event.target;
    if (this.nav.key() === this.path && el instanceof HTMLElement && el.dataset['focus']) {
      if (this.focusKey !== el.dataset['focus']) this.range = undefined;
      this.focusKey = el.dataset['focus'];
      this.save();
    }
  }

  protected writing(event: Event): void {
    const field = event.target;
    if (this.nav.key() !== this.path || !this.focusKey || !(field instanceof HTMLTextAreaElement) ||
        field.dataset['focus'] !== this.focusKey) return;
    this.range = [field.selectionStart, field.selectionEnd];
    this.save();
  }

  jumpToTop(): void {
    this.target = undefined;
    this.main().nativeElement.scrollTop = 0;
    this.save();
  }

  protected scrolled(): void {
    if (this.target !== undefined || this.nav.key() !== this.path) return;
    this.measure();
    this.follow = this.latest() && !this.away();
    this.save();
  }

  jumpToLatest(): void {
    this.target = undefined;
    this.follow = true;
    const main = this.main().nativeElement;
    main.scrollTop = main.scrollHeight;
    this.away.set(false);
    this.save();
  }

  private measure(): void {
    const area = this.main().nativeElement;
    this.away.set(area.scrollHeight - area.clientHeight - area.scrollTop > 40);
  }

  private save(): void {
    const top = this.target ?? this.main().nativeElement.scrollTop;
    this.nav.remember(this.path, { top, focus: this.focusKey, bottom: this.follow, range: this.range });
  }
}
