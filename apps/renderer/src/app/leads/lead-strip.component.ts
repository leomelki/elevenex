import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, output, viewChild } from '@angular/core';
import { CdkMenuTrigger } from '@angular/cdk/menu';
import { AgentMarkComponent } from '../conversation';
import { ButtonComponent, DropdownItemComponent, DropdownMenuComponent, EaseSwapComponent, IconComponent, TooltipDirective } from '../ui';
import { DoingLineComponent } from './doing-line.component';
import { GoalRingComponent } from './goal-ring.component';
import { PHASE_LABELS, working } from './goal-view';
import { repositories } from './lead-view';
import { LeadStore } from './lead.store';
import { LiveClockComponent } from './live-clock.component';

/** How far a goal is, in one line over its conversation. It opens to the full result. */
@Component({
  selector: 'ex-lead-strip', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, ButtonComponent, CdkMenuTrigger, DoingLineComponent, DropdownItemComponent, DropdownMenuComponent, EaseSwapComponent, GoalRingComponent, IconComponent, LiveClockComponent, TooltipDirective],
  templateUrl: './lead-strip.component.html', styleUrl: './lead-strip.component.css',
  host: { '[class.open]': 'open()' },
})
export class LeadStripComponent {
  /** The result is open below. */
  readonly open = input(false);
  /** Without the side panel the tasks are one click away from here. */
  readonly tasksHidden = input(false);
  readonly toggled = output<void>();
  readonly tasks = output<void>();
  /** The task whose branch holds the changes to look at. */
  readonly changes = output<number>();
  protected readonly leads = inject(LeadStore);
  protected readonly view = this.leads.view;
  protected readonly labels = PHASE_LABELS;
  protected readonly busy = computed(() => working(this.view().phase));
  protected readonly repos = computed(() => repositories(this.leads.goal()));
  protected readonly proven = computed(() => {
    const checks = this.view().checks, passed = checks.filter(check => check.state === 'passed').length;
    return passed ? passed + ' of ' + checks.length + ' proven' : checks.length + (checks.length === 1 ? ' outcome' : ' outcomes');
  });
  private readonly running = computed(() => [...this.leads.live().values()].filter(row => row.status === 'running'));
  protected readonly faces = computed(() => [...new Set(this.running().flatMap(row => row.harness ?? []))].slice(0, 3));
  /** What the most recent task does, or the lead itself. */
  protected readonly doing = computed(() => {
    const goal = this.leads.goal(), live = this.leads.live();
    const worker = goal && [...goal.workers].reverse().find(row => live.get(row.session)?.status === 'running');
    return live.get(worker?.session ?? goal?.session ?? 0)?.doing || worker?.note || goal?.next || '';
  });
  protected readonly finished = computed(() => {
    const replaced = new Set(this.view().replaced), rows = this.leads.rows().filter(row => !replaced.has(row.worker.task));
    return rows.length ? rows.filter(row => row.mark === 'done').length + ' of ' + rows.length + (rows.length === 1 ? ' task' : ' tasks') : '';
  });
  private readonly toggle = viewChild.required<ElementRef<HTMLButtonElement>>('toggle');
  focus(): void { this.toggle().nativeElement.focus({ preventScroll: true }); }
}
