import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ChangeDetectionStrategy, Component, ElementRef, computed, input, output, viewChild } from '@angular/core';
import { DropdownItemComponent, DropdownMenuComponent, DropdownRadioComponent, IconButtonComponent, IconComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { LeadMarkComponent } from './lead-mark.component';
import type { TaskPeekProvider, TaskToolRequest } from '../tasks';
import { LeadProgressComponent } from './lead-progress.component';
import { AUTONOMY_DETAILS, AUTONOMY_LABELS, LEAD_AUTONOMY_LEVELS, type LeadHeaderAction, type LeadHeaderView } from './lead.models';

/**
 * Above a lead's chat, in `TaskHeader`'s place and 47px shape (§4.3): its mark
 * and goal, the repository chip, `LeadProgress` (which also toggles the
 * Tasks side view), ⋯ and the panel toggle. Shrink order: the progress label
 * goes first, then the chip collapses to its icon, and the title shrinks last.
 * The ⋯ menu emits typed intents; the owner applies them.
 */
@Component({
  selector: 'ex-lead-header',
  imports: [CdkMenuTrigger, DropdownItemComponent, DropdownMenuComponent, DropdownRadioComponent, IconButtonComponent, IconComponent, StatusGlyphComponent, TooltipDirective, LeadMarkComponent, LeadProgressComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-header.component.html',
  styleUrl: './lead-header.component.css',
})
export class LeadHeaderComponent {
  readonly lead = input.required<LeadHeaderView>();
  readonly panelOpen = input(false);
  readonly readOnly = input(false);
  readonly tasksAvailable = input(true);
  readonly panelToggle = output<void>();
  readonly peek = input<TaskPeekProvider | null>(null);
  readonly toolRequested = output<TaskToolRequest>();
  readonly tasksRequested = output<void>();
  readonly action = output<LeadHeaderAction>();

  private readonly actionsTrigger = viewChild.required<ElementRef<HTMLButtonElement>>('actionsTrigger');

  /** Returns focus to ⋯ after an owner's editor opened from it closes, so it never falls to `<body>`. */
  focusActions(): void {
    this.actionsTrigger().nativeElement.focus({ preventScroll: true });
  }

  /** Progress counts the plan's tasks; tasks you took over leave it. */
  protected readonly hasPlan = computed(() => this.lead().entries.some(entry => entry.stage !== 'released'));
  protected readonly levels = LEAD_AUTONOMY_LEVELS;
  protected readonly autonomyLabels = AUTONOMY_LABELS;
  protected readonly autonomyDetails = AUTONOMY_DETAILS;
  protected readonly chip = computed(() => {
    const checkout = this.lead().checkout;
    if (!checkout) return this.lead().repository ?? '';
    return `${checkout.repo} · ${checkout.ref} @ ${checkout.commit} · read only`;
  });
  protected readonly chipTooltip = computed(() => {
    const checkout = this.lead().checkout;
    if (!checkout) return 'Repository for this lead’s tasks';
    const behind = checkout.behindBy ? `, ${checkout.behindBy} behind ${checkout.ref}` : '';
    return `A private snapshot of ${checkout.ref} @ ${checkout.commit}, ${checkout.freshness}${behind}. The lead reads it and never changes it; every change happens in a task.`;
  });
}
