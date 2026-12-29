import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import type { InboxCommand, InboxOutcome } from '@elevenex/shared';
import { ButtonComponent, DropdownItemComponent, DropdownMenuComponent, IconComponent, ModalLayerComponent, TooltipDirective } from '../ui';
import { InboxActions, target } from './inbox-actions';

type Control = 'pause' | 'resume' | 'prioritize' | 'stop' | 'handoff';

@Component({
  selector: 'ex-inbox-controls',
  imports: [ButtonComponent, CdkMenuTrigger, DropdownItemComponent, DropdownMenuComponent, IconComponent, ModalLayerComponent, TooltipDirective],
  templateUrl: './inbox-controls.component.html',
  styleUrl: './inbox-controls.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxControlsComponent {
  readonly row = input.required<InboxOutcome>();
  readonly project = input(false);
  protected readonly actions = inject(InboxActions);
  protected readonly label = computed(() => this.project() ? 'project' : 'goal');
  protected readonly confirmation = signal<{ command: InboxCommand; title: string; handoff: boolean } | null>(null);
  protected readonly open = signal(false);

  protected control(kind: Control): void {
    const row = this.row(), base = { ...target(row), requestId: crypto.randomUUID() };
    const command: InboxCommand = kind === 'handoff' ? { ...base, kind } :
      { ...base, kind, ...(this.project() ? { projectWide: true } : {}) };
    if (kind === 'stop' || kind === 'handoff') {
      this.confirmation.set({ command, title: this.project() ? row.project : row.title, handoff: kind === 'handoff' });
      this.open.set(true);
    } else void this.actions.submit(command);
  }
}
