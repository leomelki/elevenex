import { CdkTrapFocus, A11yModule } from "@angular/cdk/a11y";
import {
  CdkConnectedOverlay,
  OverlayModule,
  type ConnectedPosition,
} from "@angular/cdk/overlay";
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from "@angular/core";
import {
  AutoHeightDirective,
  ContextMeterComponent,
  IconComponent,
  KbdComponent,
  KeysPipe,
} from "../../ui";
import type { AgentConfig, AgentHarness } from "../conversation.models";
import { thinkingLabel } from "./agent-config";
import { AgentMenuComponent } from "./agent-menu.component";
import { AgentPlanMeterComponent } from "./agent-plan-meter.component";
import { AgentUsageComponent } from "./agent-usage.component";
import { PopoverPresence } from "./popover-presence";

import { AgentMarkComponent } from "./agent-mark.component";

/** Owns anchored surfaces, delayed usage disclosure and focus; settings stay controlled. */
@Component({
  selector: "ex-agent-picker",
  imports: [
    AgentMarkComponent,
    OverlayModule,
    A11yModule,
    AutoHeightDirective,
    IconComponent,
    ContextMeterComponent,
    KbdComponent,
    KeysPipe,
    AgentMenuComponent,
    AgentPlanMeterComponent,
    AgentUsageComponent,
  ],
  templateUrl: "./agent-picker.component.html",
  styleUrl: "./agent-picker.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    "(mousemove)": "usageHovered.set(!open())",
    "(mouseleave)": "usageHovered.set(false)",
    "(focusin)": "focusTrigger()",
    "(focusout)": "usageFocused.set(false)",
  },
})
export class AgentPickerComponent {
  readonly value = input.required<AgentConfig>();
  readonly purpose = input('');
  readonly harnesses = input<readonly AgentHarness[]>([]);
  readonly locked = input(true);
  readonly disabled = input(false);
  readonly busy = input(false);
  readonly modelsRefreshAvailable = input(false);
  readonly modelsLoading = input(false);
  readonly modelsError = input('');
  readonly modelsRefreshRequested = output<void>();
  readonly showFork = input(true);
  readonly showSavePreset = input(true);
  readonly reasoningAvailable = input(true);
  readonly fastAvailable = input(true);
  readonly canCompact = input(false);
  readonly changed = output<AgentConfig>();
  readonly fork = output<void>();
  readonly savePreset = output<AgentConfig>();
  readonly compactRequested = output<void>();
  readonly open = signal(false);
  protected readonly usageOpen = signal(false);
  protected readonly usageHovered = signal(false);
  protected readonly usageFocused = signal(false);
  private readonly destroy = inject(DestroyRef);
  private readonly element =
    inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly menu = new PopoverPresence(
    this.open,
    () => ({
      value: this.value(),
      harnesses: this.harnesses(),
      locked: this.locked(),
      busy: this.busy(),
      modelsRefreshAvailable: this.modelsRefreshAvailable(),
      modelsLoading: this.modelsLoading(),
      modelsError: this.modelsError(),
      showFork: this.showFork(),
      showSavePreset: this.showSavePreset(),
      reasoningAvailable: this.reasoningAvailable(),
      fastAvailable: this.fastAvailable(),
      canCompact: this.canCompact(),
    }),
    this.element,
    this.destroy,
  );
  protected readonly usage = new PopoverPresence(
    this.usageOpen,
    () => this.value(),
    this.element,
    this.destroy,
  );
  private readonly dialog = viewChild<ElementRef<HTMLElement>>("dialog");
  private readonly focusTrap = viewChild(CdkTrapFocus);
  private readonly overlay = viewChild<CdkConnectedOverlay>("settingsOverlay");
  private readonly usageOverlay =
    viewChild<CdkConnectedOverlay>("usageOverlay");
  protected readonly above = signal(true);
  protected readonly usageId = `agent-usage-${crypto.randomUUID()}`;
  protected readonly positions: ConnectedPosition[] = [
    {
      originX: "start",
      originY: "top",
      overlayX: "start",
      overlayY: "bottom",
      offsetY: -6,
    },
    {
      originX: "start",
      originY: "bottom",
      overlayX: "start",
      overlayY: "top",
      offsetY: 6,
    },
  ];
  /** The harness rail adds a column only while the harness can still change. */
  protected readonly menuWidth = computed(
    () =>
      `min(${!this.locked() && this.harnesses().length > 1 ? 340 : 296}px, calc(100vw - var(--space-8)))`,
  );
  protected readonly hasUsage = computed(
    () => this.value().context !== undefined || !!this.value().plan,
  );
  protected readonly harnessLabel = computed(
    () =>
      this.harnesses().find((h) => h.id === this.value().harness)?.label ||
      this.value().harness,
  );
  protected readonly modelLabel = computed(
    () =>
      this.value().modelLabel ||
      this.harnesses()
        .find((h) => h.id === this.value().harness)
        ?.models.find((m) => m.id === this.value().model)?.label ||
      this.value().model ||
      "Choose model",
  );
  protected readonly subtitle = computed(() => {
    const thinking = this.value().thinking;
    return [
      this.value().preset ? this.modelLabel() : "",
      thinking ? thinkingLabel(thinking) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  });
  private readonly disclosureEligible = computed(
    () =>
      this.hasUsage() &&
      !this.open() &&
      !this.disabled() &&
      (this.usageHovered() || this.usageFocused()),
  );
  private restoreTarget: HTMLElement | null = null;
  private restoringFocus = false;
  private focused = false;

  constructor() {
    let wasOpen = false;
    effect(() => {
      const open = this.open();
      if (open && !wasOpen) {
        this.restoreTarget =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        this.usageOpen.set(false);
        // Settings consume this interaction. Listen for actual mouse movement:
        // removing the backdrop can synthesize mouseenter over a still cursor.
        this.usageHovered.set(false);
        this.usageFocused.set(false);
      } else if (!open && wasOpen) {
        this.restoreFocus();
      }
      wasOpen = open;
    });
    effect((cleanup) => {
      if (!this.disclosureEligible()) {
        this.usageOpen.set(false);
        return;
      }
      const timer = setTimeout(() => {
        if (this.disclosureEligible()) this.usageOpen.set(true);
      }, 400);
      cleanup(() => clearTimeout(timer));
    });
    afterRenderEffect(() => {
      if (this.disabled()) {
        this.open.set(false);
      }
      const open = this.open();
      const trap = this.focusTrap();
      const settingsRef = this.menu.rendered()
        ? this.overlay()?.overlayRef
        : undefined;
      const usageRef = this.usage.rendered()
        ? this.usageOverlay()?.overlayRef
        : undefined;
      // Keep portals for exit without intercepting the underlying interface.
      if (settingsRef?.backdropElement)
        settingsRef.backdropElement.style.pointerEvents = open ? "" : "none";
      if (settingsRef)
        settingsRef.overlayElement.style.pointerEvents = open ? "" : "none";
      if (usageRef) usageRef.overlayElement.style.pointerEvents = "none";
      if (open && trap && !this.focused) {
        this.focused = true;
        void trap.focusTrap.focusInitialElementWhenReady().then(() => {
          const filter = this.dialog()?.nativeElement.querySelector<HTMLInputElement>("input[cdkFocusInitial]");
          if (this.open() && filter && filter === document.activeElement) filter.select();
        });
      }
      if (!open) this.focused = false;
      if (open && this.busy()) {
        // A nested dropdown can close after becoming disabled. Wait until all
        // render callbacks have released it before recovering its lost focus.
        queueMicrotask(() => {
          if (this.destroy.destroyed || !this.open() || !this.busy()) return;
          const active = document.activeElement;
          if (
            active === document.body ||
            (active instanceof HTMLElement &&
              this.dialog()?.nativeElement.contains(active) &&
              active.matches(":disabled"))
          )
            this.dialog()
              ?.nativeElement.querySelector<HTMLElement>("[cdkFocusInitial]")
              ?.focus({ preventScroll: true });
        });
      }
    });
    this.destroy.onDestroy(() => {
      this.restoreFocus();
    });
  }
  openPicker(): void {
    if (!this.disabled()) this.open.set(true);
  }
  closePicker(): void {
    this.open.set(false);
    this.restoreFocus();
  }
  protected toggle(): void {
    if (!this.disabled()) this.open.update((open) => !open);
  }
  protected focusTrigger(): void {
    this.usageFocused.set(!this.open() && !this.restoringFocus);
  }
  protected changeAgent(value: AgentConfig): void {
    this.changed.emit(value);
  }
  protected overlayKey(event: KeyboardEvent): void {
    const pane = this.overlay()?.overlayRef?.overlayElement;
    if (
      !this.open() ||
      event.defaultPrevented ||
      !(event.target instanceof Node)
    )
      return;
    // Focus reaches the menu a frame after it opens; Escape pressed on the chip
    // in that frame still belongs to this menu.
    if (
      event.key === "Escape" &&
      this.element.contains(event.target) &&
      !pane?.contains(event.target)
    ) {
      event.preventDefault();
      this.open.set(false);
      return;
    }
    if (!pane?.contains(event.target)) return;
    // CDK's trap anchors are also owned by the pane. A fully disabled form
    // needs a stable focus destination until its controls become available.
    if (
      event.key === "Tab" &&
      !this.dialog()?.nativeElement.querySelector("button:not(:disabled), input:not(:disabled)")
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.dialog()
        ?.nativeElement.querySelector<HTMLElement>("[cdkFocusInitial]")
        ?.focus({ preventScroll: true });
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.open.set(false);
    }
  }
  private restoreFocus(): void {
    const focus = document.activeElement;
    if (
      (this.overlay()?.overlayRef?.overlayElement?.contains(focus) ||
        focus === document.body) &&
      this.restoreTarget?.isConnected &&
      !this.restoreTarget.matches(":disabled")
    ) {
      this.restoringFocus = true;
      try {
        this.restoreTarget.focus({ preventScroll: true });
      } finally {
        this.restoringFocus = false;
      }
    }
  }
}
