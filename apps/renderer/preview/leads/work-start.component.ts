import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, SegmentedComponent, type SegmentOption } from '../../src/app/ui';
import type { ProjectHue } from '../../src/app/tasks/task.models';
import { LeadMarkComponent } from './lead-mark.component';
import type { CrewAgent } from './lead.models';

/** Who drives new work: you, in one task; or a lead, across several. */
export type WorkMode = 'task' | 'lead';

const MODES: readonly SegmentOption[] = [
  { id: 'task', label: 'Task', icon: 'task', title: 'You and one agent, on one branch · ⌘N' },
  { id: 'lead', label: 'Lead', icon: 'lead', title: 'A lead plans it and runs tasks side by side · ⌘L' },
];

/**
 * The one place new work starts. You type what you want first and pick who
 * drives it with one switch, which keeps the draft. Task: you and one agent on
 * a new branch. Lead: a lead plans it, runs tasks side by side and brings you
 * only the decisions. A draft that reads like several tasks offers the lead.
 */
@Component({
  selector: 'ex-work-start',
  imports: [EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, SegmentedComponent, LeadMarkComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './work-start.component.html',
  styleUrl: './work-start.component.css',
  host: { '[attr.data-mode]': 'mode()' },
})
export class WorkStartComponent {
  readonly mode = input<WorkMode>('task');
  readonly project = input('Payments API');
  readonly hue = input<ProjectHue>('ocean');
  readonly repo = input('web');
  readonly base = input('main');
  /** Task mode: the branch it creates, named from the draft by the owner. */
  readonly branch = input('');
  readonly crew = input.required<CrewAgent>();
  readonly examples = input<readonly string[]>([]);
  /** The owner's judgement that the draft holds several pieces of work. */
  readonly suggestLead = input(false);
  readonly modeChange = output<WorkMode>();
  readonly example = output<string>();
  readonly branchRequested = output<HTMLElement>();
  readonly crewRequested = output<HTMLElement>();

  protected readonly modes = MODES;
  protected readonly heading = computed(() => this.mode() === 'lead' ? 'What’s the goal?' : 'What should we work on?');

  protected change(id: string): void {
    if (id === 'task' || id === 'lead') this.modeChange.emit(id);
  }

  protected request(event: Event, kind: 'branch' | 'crew'): void {
    if (!(event.currentTarget instanceof HTMLElement)) return;
    if (kind === 'branch') this.branchRequested.emit(event.currentTarget);
    else this.crewRequested.emit(event.currentTarget);
  }
}
