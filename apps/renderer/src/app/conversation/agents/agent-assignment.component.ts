import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { SessionAgentSender } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../../ui';
import { AgentMarkComponent } from '../composer/agent-mark.component';
import { agentControl, sessionAgentTitle, type AgentWorkIntent } from './agent-work.models';

@Component({
  selector: 'ex-agent-assignment',
  imports: [AgentMarkComponent, ButtonComponent, IconComponent],
  templateUrl: './agent-assignment.component.html',
  styleUrl: './agent-assignment.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AgentAssignmentComponent {
  readonly sender = input.required<SessionAgentSender>();
  readonly time = input('');
  readonly taskId = input<number>();
  protected readonly linked = computed(() => {
    const source = this.sender().session.taskId;
    return source !== undefined && this.taskId() !== undefined && source !== this.taskId();
  });
  readonly controlsDisabled = input(false);
  readonly requested = output<AgentWorkIntent>();
  protected readonly title = computed(() => sessionAgentTitle(this.sender().session));

  protected link(event: Event): void {
    this.requested.emit({ target: { kind: 'session', session: this.sender().session }, action: 'return', origin: agentControl(event) });
  }
}
