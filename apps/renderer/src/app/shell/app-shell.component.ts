import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  type OnChanges,
  signal,
  ElementRef,
  afterNextRender,
  afterRenderEffect,
  inject,
  input,
  linkedSignal,
  output,
  untracked,
  viewChild,
} from "@angular/core";
import { _IdGenerator } from '@angular/cdk/a11y';
import { TitleBarComponent } from "../machines/title-bar.component";
import { IconComponent } from '../ui';
import { PanelResizeDirective, type PanelResizeEnd } from './panel-resize.directive';

const EXPAND_THRESHOLD = 96;
const EXPAND_DISARM_THRESHOLD = 64;

/** Region layout only. The owning feature supplies navigation, chat and side views. */
@Component({
  selector: "ex-app-shell",
  imports: [TitleBarComponent, PanelResizeDirective, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    "[class.embedded]": "!titleBar()",
    "[class.panel-open]": "panelOpen()",
    "[class.panel-retained]": "panelPresent()",
    "[class.wide-review]": "takingOver()",
    "[class.direct-panel-width]": "directWidth()",
    "[class.panel-resizing]": "panelResizing()",
    "[class.panel-expand-armed]": "expandArmed()",
    "(keydown.escape)": "leaveReview()",
    "(focusin)": "rememberFocus($event)",
  },
  templateUrl: "./app-shell.component.html",
  styleUrl: "./app-shell.component.css",
})
export class AppShellComponent implements OnChanges {
  /** MachineApp owns native chrome; standalone compositions include it here. */
  readonly titleBar = input(true);
  readonly panelOpen = input(false);
  private readonly retainedPanel = signal(false);
  private readonly retainedWide = signal(false);
  /** Visual lifetime only; closed contents are already inert during their exit. */
  readonly panelPresent = computed(() => this.panelOpen() || this.retainedPanel());
  readonly wideReview = input(false);
  /** Keep the outgoing feature layout until its closing picture is gone. */
  readonly panelWide = computed(() => !this.panelOpen() && this.retainedPanel() ? this.retainedWide() : this.wideReview());
  readonly panelLabel = input("Side panel");
  /** A persistent tool rail reserves horizontal space; cover the chat when a split would crowd both panes. */
  readonly toolRail = input(false);
  readonly reviewExited = output<void>();
  readonly panelExpandRequested = output<void>();
  readonly panelCloseRequested = output<void>();
  private readonly compactViewport = signal(false);
  readonly compact = computed(() => this.compactViewport() ||
    (this.toolRail() && this.availableWidth() > 0 && this.availableWidth() < 860));
  protected readonly takingOver = computed(() => this.panelOpen() && (this.wideReview() || this.compact()));
  protected readonly panelId = inject(_IdGenerator).getId('ex-side-panel-');
  private readonly workspace = viewChild.required<ElementRef<HTMLElement>>('workspace');
  private readonly availableWidth = signal(0);
  private readonly defaultWidth = signal(440);
  private readonly preferredWidth = signal<number | null>(null);
  protected readonly panelMinimum = computed(() => Math.min(320, Math.floor(this.availableWidth() / 2)));
  protected readonly panelMaximum = computed(() => {
    const available = this.availableWidth();
    // Reserve room for writing. In smaller split layouts, keep a proportional
    // chat column so both panes still have room to adjust before compact mode.
    const chat = Math.min(360, Math.ceil(available * 0.4));
    return Math.min(1000, available - chat);
  });
  protected readonly canResize = computed(() =>
    this.panelOpen() && !this.takingOver() && this.panelMaximum() > this.panelMinimum());
  private readonly drag = linkedSignal<boolean, { width: number | null; armed: boolean } | null>({
    source: this.canResize, computation: () => null,
  });
  readonly panelResizing = computed(() => this.drag() !== null);
  private readonly overshoot = computed(() => Math.max(0, (this.drag()?.width ?? 0) - this.panelMaximum()));
  protected readonly expandArmed = computed(() => !!this.drag()?.armed && this.overshoot() >= EXPAND_DISARM_THRESHOLD);
  protected readonly resizeProgress = computed(() => Math.min(1, this.overshoot() / EXPAND_THRESHOLD));
  // The pane stretches against the split limit while the chat keeps its reserved width.
  protected readonly resizeStretch = computed(() => 48 * (1 - Math.exp(-this.overshoot() / 120)));
  protected readonly expandCuePosition = signal<{ width: number; y: number } | null>(null);
  protected readonly panelWidth = computed(() => this.availableWidth() > 0
    ? this.clampWidth(this.drag()?.width ?? this.preferredWidth() ?? this.defaultWidth())
    : null);
  // Hold the chat's width from the last drag frame while it recedes behind
  // the panel. Returning to the split restores the saved width.
  private readonly takeoverChatWidth = linkedSignal<boolean, number | null>({
    source: this.wideReview,
    computation: (wide, previous) => wide ? previous?.value ?? null : null,
  });
  protected readonly chatSplitWidth = computed(() => {
    const takeoverWidth = this.wideReview() && this.panelOpen() ? this.takeoverChatWidth() : null;
    return takeoverWidth === null ? this.panelWidth() : this.clampWidth(takeoverWidth);
  });
  /** The receded chat's edge beside a takeover; `availableWidth` already excludes the gutter. */
  private readonly chatPeekWidth = signal(0);
  /**
   * Where the panel's width comes to rest once its current transition ends.
   * Contents choose their layout from it, so columns and gutters open and
   * close with the panel's motion instead of partway through or after it.
   */
  readonly settledPanelWidth = computed<number | undefined>(() => {
    const available = this.availableWidth();
    if (available <= 0) return undefined;
    // A closing panel keeps its outgoing layout, including a wide one.
    if (this.panelWide() || this.compact()) return Math.max(0, available - this.chatPeekWidth());
    return this.panelWidth() ?? undefined;
  });
  // Direct interaction and fit changes have no easing. Visibility and takeover
  // changes reset this flag so the shell still owns their width transitions.
  protected readonly directWidth = linkedSignal({ source: this.canResize, computation: () => false });
  private readonly root =
    inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private returnFocus?: HTMLElement;
  private wasOpen?: boolean;
  private wasWide?: boolean;

  constructor() {
    const destroyRef = inject(DestroyRef);
    const media = matchMedia('(max-width: 700px)');
    const changed = () => this.compactViewport.set(media.matches);
    changed(); media.addEventListener('change', changed);
    destroyRef.onDestroy(() => media.removeEventListener('change', changed));
    afterNextRender(() => {
      const workspace = this.workspace().nativeElement;
      const styles = getComputedStyle(workspace);
      const gutter = Number.parseFloat(styles.getPropertyValue('--space-2')) || 8;
      const defaultWidth = Number.parseFloat(styles.getPropertyValue('--panel-width'));
      if (defaultWidth > 0) this.defaultWidth.set(defaultWidth);
      // The hidden peek still lays out at the chat-peek width.
      const peek = this.root.querySelector<HTMLElement>('.peek');
      this.chatPeekWidth.set(peek?.offsetWidth ?? 0);
      const measure = () => {
        const previous = this.panelWidth();
        this.availableWidth.set(Math.max(0, workspace.clientWidth - gutter));
        if (previous !== null && previous !== this.panelWidth() && this.canResize()) this.directWidth.set(true);
      };
      measure();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(measure);
      observer.observe(workspace);
      destroyRef.onDestroy(() => observer.disconnect());
    });
    afterRenderEffect(onCleanup => {
      const open = this.panelOpen();
      const panel = this.root.querySelector<HTMLElement>('.panel');
      const inner = this.root.querySelector<HTMLElement>('.panel-inner');
      if (!panel || !inner) return;
      if (open) {
        inner.style.removeProperty('width');
        this.retainedPanel.set(true);
        this.retainedWide.set(this.wideReview());
        return;
      }
      if (!untracked(this.retainedPanel)) return;
      // Preserve the outgoing layout, including a wide or interrupted panel.
      // Width clipping slides it away without squeezing its contents.
      inner.style.width = `${inner.clientWidth}px`;
      let stopped = false;
      const finish = () => {
        if (stopped || this.panelOpen()) return;
        inner.style.removeProperty('width');
        this.retainedPanel.set(false);
      };
      const frame = requestAnimationFrame(() => {
        const motion = (panel.getAnimations?.() ?? []).filter(animation => 'transitionProperty' in animation && animation.transitionProperty === 'width');
        void Promise.allSettled(motion.map(animation => animation.finished)).then(finish);
      });
      onCleanup(() => { stopped = true; cancelAnimationFrame(frame); inner.style.removeProperty('width'); });
    });
    afterRenderEffect(() => {
      const open = this.panelOpen();
      const wide = this.takingOver();
      const panel = this.root.querySelector<HTMLElement>(".panel");
      const peek = this.root.querySelector<HTMLElement>(".peek");
      const active = document.activeElement;
      // A restored wide panel can already be open on its first render.
      if (wide && this.wasWide !== true)
        panel
          ?.querySelector<HTMLElement>(
            'button:not(:disabled, [tabindex="-1"]), [tabindex="0"], input:not(:disabled, [tabindex="-1"])',
          )
          ?.focus({ preventScroll: true });
      if (
        ((!open && this.wasOpen) || (!wide && this.wasWide)) &&
        (active === document.body ||
          (active instanceof Node && (panel?.contains(active) || peek?.contains(active))))
      ) {
        if (
          this.returnFocus?.isConnected &&
          !this.returnFocus.closest("[inert]")
        )
          this.returnFocus.focus({ preventScroll: true });
      }
      this.wasOpen = open;
      this.wasWide = wide;
    });
  }

  protected resizePanel(width: number | null): void {
    if (width !== null) {
      width = this.clampWidth(width);
      if (width === this.panelWidth()) return;
    }
    this.directWidth.set(true);
    this.preferredWidth.set(width);
  }

  protected startResize(): void {
    this.drag.set({ width: null, armed: false });
  }

  protected moveResize({ width, y }: { width: number; y: number }): void {
    const drag = this.drag();
    if (!drag) return;
    const overshoot = width - this.panelMaximum();
    const armed = overshoot >= (this.expandArmed() ? EXPAND_DISARM_THRESHOLD : EXPAND_THRESHOLD);
    if (overshoot > 0 || this.clampWidth(width) !== this.panelWidth()) this.directWidth.set(true);
    this.drag.set({ width, armed });
    if (armed) this.expandCuePosition.set({ width: this.panelMaximum() + this.resizeStretch(), y });
  }

  protected endResize(reason: PanelResizeEnd): void {
    const drag = this.drag();
    if (!drag) return;
    const width = this.panelWidth();
    // Capture or focus can be lost before pointerup. Keep the last width in
    // that case, and require a release to confirm a fullscreen takeover.
    const expanded = reason === 'released' && this.expandArmed();
    if (this.overshoot() > 0) this.directWidth.set(false);
    this.drag.set(null);
    if (reason === 'cancelled') return;
    if (expanded) {
      this.takeoverChatWidth.set(width);
      this.panelExpandRequested.emit();
      return;
    }
    if (drag.width !== null && width !== this.panelWidth()) this.preferredWidth.set(width);
  }

  private clampWidth(width: number): number {
    return Math.max(this.panelMinimum(), Math.min(this.panelMaximum(), width));
  }

  ngOnChanges(): void {
    // The trigger can be in the region about to become inert. Release it
    // before aria-hidden changes. The render effect restores focus afterwards.
    const active = this.root.ownerDocument.activeElement;
    if (active instanceof HTMLElement && this.root.contains(active) &&
      ((!this.panelOpen() && active.closest('.panel')) ||
       (this.panelOpen() && this.takingOver() && active.closest('main')))) active.blur();
  }

  protected rememberFocus(event: FocusEvent): void {
    // The chat peek belongs to the takeover; leaving it restores focus to the chat.
    if (event.target instanceof HTMLElement && !event.target.closest(".panel, .peek"))
      this.returnFocus = event.target;
  }
  protected leaveReview(): void {
    if (this.compact() && this.panelOpen()) this.panelCloseRequested.emit();
    else if (this.wideReview()) this.reviewExited.emit();
  }
}
