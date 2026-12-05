import {
  ChangeDetectionStrategy,
  Component,
  afterNextRender,
  computed,
  input,
  linkedSignal,
  output,
  signal,
} from "@angular/core";
import { thinkingLabel } from "./agent-config";

/**
 * Thinking level as one stepped track, from faster to smarter. A native range
 * keeps keyboard, pointer and assistive behavior. Dragging previews the level;
 * a level is emitted once it is committed, never for every intermediate step.
 */
@Component({
  selector: "ex-thinking-slider",
  templateUrl: "./thinking-slider.component.html",
  styleUrl: "./thinking-slider.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ThinkingSliderComponent {
  /** Provider-ordered levels, from least to most reasoning. */
  readonly levels = input.required<readonly string[]>();
  readonly value = input<string>();
  readonly disabled = input(false);
  readonly busy = input(false);
  readonly changed = output<string>();
  protected readonly id = `thinking-${crypto.randomUUID()}`;
  protected readonly live = signal(false);
  private readonly selected = computed(() =>
    this.levels().indexOf(this.value() ?? ""),
  );
  /**
   * The thumb follows a drag and keeps a committed level while the owner applies
   * it. A new value, or the end of an update, re-syncs it,
   * so a rejected change returns to the actual level.
   */
  protected readonly shown = linkedSignal({
    source: () => ({ selected: this.selected(), busy: this.busy(), disabled: this.disabled() }),
    computation: ({ selected, busy, disabled }, previous): number =>
      busy && !disabled && selected === previous?.source.selected ? previous.value : selected,
  });
  protected readonly unset = computed(() => this.shown() < 0);
  protected readonly label = computed(() => {
    const level = this.levels()[this.shown()];
    return level ? thinkingLabel(level) : "Default";
  });
  protected readonly levelText = computed(() => [{ label: this.label() }]);
  protected readonly last = computed(() => Math.max(1, this.levels().length - 1));
  protected readonly fraction = computed(
    () => Math.max(0, this.shown()) / this.last(),
  );
  protected readonly ticks = computed(() =>
    this.levels().map((level, index) => ({
      level,
      at: index / this.last(),
    })),
  );

  constructor() {
    afterNextRender(() => this.live.set(true));
  }

  protected blockPointer(event: PointerEvent): void {
    if (this.busy()) event.preventDefault();
  }
  protected preview(event: Event): void {
    const range = event.target as HTMLInputElement;
    if (this.busy() || this.disabled()) {
      range.value = String(Math.max(0, this.shown()));
      return;
    }
    this.shown.set(Number(range.value));
  }
  protected initialKey(event: KeyboardEvent): void {
    if (
      ![
        "Home",
        "End",
        "ArrowLeft",
        "ArrowDown",
        "ArrowRight",
        "ArrowUp",
        "PageDown",
        "PageUp",
      ].includes(event.key)
    )
      return;
    if (this.busy()) {
      event.preventDefault();
    } else if (this.unset() && !this.disabled() && event.key !== "End" && event.key !== "PageUp") {
      event.preventDefault();
      this.commitInitial(event);
    }
  }
  /** An unset range already sits at zero, so selecting its first step does not
   * produce a native change event. Other selections retain native drag behavior. */
  protected commitInitial(event: Event): void {
    if (!this.unset() || this.disabled() || this.busy()) return;
    this.preview(event);
    this.commit(event);
  }
  protected commit(event: Event): void {
    const level = this.levels()[Number((event.target as HTMLInputElement).value)];
    if (level && !this.disabled() && !this.busy() && level !== this.value())
      this.changed.emit(level);
  }
}
