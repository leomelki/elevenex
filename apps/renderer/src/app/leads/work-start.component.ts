import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input, model, output, untracked } from '@angular/core';
import { EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, SegmentedComponent, type SegmentOption } from '../ui';
import type { ProjectMark } from '../tasks/task.models';
import { LeadMarkComponent } from './lead-mark.component';
import { workStartLabel, type WorkMode } from './lead.models';

const MODES: readonly SegmentOption[] = [
  { id: 'task', label: 'Task', icon: 'task', title: 'You and one agent, on one branch · ⌘N' },
  { id: 'lead', label: 'Lead', icon: 'lead', title: 'A lead plans it and runs tasks side by side · ⌘L' },
];

/**
 * The one place new work starts (§4.10). You type first and pick who drives
 * it with one switch, which keeps the draft: the composer is projected and
 * stays mounted across modes, so the owner's draft survives every switch.
 * Where it runs (project, repository, branch, agent, autonomy) belongs in the
 * projected composer's own toolbar, through its `composerSettings` slot, so the
 * surface is the ordinary composer. The owner names the composer's Send with
 * `workStartLabel(mode)` and starts the work on submit.
 */
@Component({
  selector: 'ex-work-start',
  imports: [EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, SegmentedComponent, LeadMarkComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './work-start.component.html',
  styleUrl: './work-start.component.css',
  host: { '[attr.data-mode]': 'mode()', '[attr.aria-busy]': 'busy()' },
})
export class WorkStartComponent {
  readonly mode = model<WorkMode>('task');
  /** Colours the lead mark; null keeps the neutral hue. */
  readonly project = input<ProjectMark | null>(null);
  /** The owner's judgement that the draft holds several pieces of work. */
  readonly suggestLead = input(false);
  readonly examples = input<readonly string[]>([]);
  readonly busy = input(false);
  readonly error = input<string | null>(null);
  /** Why Start is unavailable (no project or repository yet), shown below the composer. */
  readonly notice = input<string | null>(null);

  readonly example = output<string>();
  readonly retry = output<void>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  protected readonly modes = MODES;
  protected readonly heading = computed(() => this.mode() === 'lead' ? 'What’s the goal?' : 'What should we work on?');
  protected readonly startLabel = computed(() => workStartLabel(this.mode()));
  protected readonly hue = computed(() => this.project()?.hue ?? 'steel');

  constructor() {
    // A cleared error folds its Retry away; focus returns to the draft rather than <body>.
    let shown: string | null = null;
    effect(() => {
      const error = this.error();
      untracked(() => {
        const cleared = shown !== null && error === null;
        shown = error;
        const active = this.host.ownerDocument.activeElement;
        if (cleared && active instanceof Element && active.closest('.error')) {
          afterNextRender({ write: () => this.focusDraft() }, { injector: this.injector });
        }
      });
    });
  }

  private focusDraft(): void {
    const field = this.host.querySelector<HTMLElement>('.composer textarea, .composer [contenteditable="true"]')
      ?? this.host.querySelector<HTMLElement>('.switch button[aria-checked="true"]');
    field?.focus();
  }

  protected change(id: string): void {
    if (id === 'task' || id === 'lead') this.mode.set(id);
  }

  /** The hint folds away once pressed; focus moves to the now-selected Lead switch, never to <body>. */
  protected giveToLead(): void {
    this.mode.set('lead');
    afterNextRender({ write: () => this.host.querySelector<HTMLElement>('.switch button[aria-checked="true"]')?.focus() }, { injector: this.injector });
  }
}
