import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input, model, output, untracked } from '@angular/core';
import {
  DropdownComponent,
  EaseSwapComponent,
  FoldComponent,
  IconComponent,
  KbdComponent,
  SegmentedComponent,
  type DropdownOption,
  type SegmentOption,
} from '../ui';
import type { ProjectMark } from '../tasks/task.models';
import { LeadMarkComponent } from './lead-mark.component';
import { AUTONOMY_DETAILS, AUTONOMY_LABELS, LEAD_AUTONOMY_LEVELS, workStartLabel, type LeadAgentMark, type LeadAutonomy, type WorkMode } from './lead.models';

const MODES: readonly SegmentOption[] = [
  { id: 'task', label: 'Task', icon: 'task', title: 'You and one agent, on one branch · ⌘N' },
  { id: 'lead', label: 'Lead', icon: 'lead', title: 'A lead plans it and runs tasks side by side · ⌘L' },
];

const AUTONOMY_OPTIONS: readonly DropdownOption[] = LEAD_AUTONOMY_LEVELS.map(level => ({ id: level, label: AUTONOMY_LABELS[level], detail: AUTONOMY_DETAILS[level] }));

/**
 * The one place new work starts (§4.10). You type first and pick who drives
 * it with one switch, which keeps the draft: the composer is projected and
 * stays mounted across modes, so the owner's draft survives every switch.
 * Where it runs is one line of chips; Lead mode adds a labelled autonomy
 * picker. The owner labels the composer's primary button with
 * `workStartLabel(mode)` and starts the work on submit.
 */
@Component({
  selector: 'ex-work-start',
  imports: [DropdownComponent, EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, SegmentedComponent, LeadMarkComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './work-start.component.html',
  styleUrl: './work-start.component.css',
  host: { '[attr.data-mode]': 'mode()', '[attr.aria-busy]': 'busy()' },
})
export class WorkStartComponent {
  readonly mode = model<WorkMode>('task');
  /** Lead mode: stored on the lead it starts, never window-global. */
  readonly autonomy = model<LeadAutonomy>('auto');
  readonly project = input<ProjectMark | null>(null);
  /** All projects: the project chip opens a picker. */
  readonly projectPickable = input(false);
  /** Shown when the project has several repositories. */
  readonly repo = input<string | null>(null);
  readonly repoPickable = input(false);
  /** Task mode: the branch named from the draft by the owner. */
  readonly branch = input('');
  /** The chosen branch already exists: the chip names it instead of “from base”. */
  readonly existingBranch = input(false);
  readonly base = input('main');
  /** Lead mode: the preset its tasks run on. */
  readonly crew = input<LeadAgentMark | null>(null);
  /** The owner's judgement that the draft holds several pieces of work. */
  readonly suggestLead = input(false);
  readonly examples = input<readonly string[]>([]);
  readonly busy = input(false);
  readonly error = input<string | null>(null);

  readonly projectRequested = output<HTMLElement>();
  readonly repoRequested = output<HTMLElement>();
  readonly branchRequested = output<HTMLElement>();
  readonly crewRequested = output<HTMLElement>();
  readonly example = output<string>();
  readonly retry = output<void>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  protected readonly modes = MODES;
  protected readonly autonomyOptions = AUTONOMY_OPTIONS;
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

  protected setAutonomy(id: string): void {
    const level = LEAD_AUTONOMY_LEVELS.find(candidate => candidate === id);
    if (level) this.autonomy.set(level);
  }

  protected request(event: Event, kind: 'project' | 'repo' | 'branch' | 'crew'): void {
    if (!(event.currentTarget instanceof HTMLElement)) return;
    const origin = event.currentTarget;
    if (kind === 'project') this.projectRequested.emit(origin);
    else if (kind === 'repo') this.repoRequested.emit(origin);
    else if (kind === 'branch') this.branchRequested.emit(origin);
    else this.crewRequested.emit(origin);
  }
}
