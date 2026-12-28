import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { TaskTerminalAgent, TaskTerminalOperation } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../ui';

/** What an agent does with a terminal, and what the person can do about it. */
@Component({
  selector: 'ex-agent-terminal-controls',
  imports: [ButtonComponent, IconComponent],
  templateUrl: './agent-terminal-controls.component.html',
  styleUrl: './agent-terminal-controls.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AgentTerminalControlsComponent {
  readonly agent = input.required<TaskTerminalAgent>();
  /** Where the command runs or would run. */
  readonly cwd = input('');
  readonly exitCode = input<number | null>(null);
  readonly disabled = input(false);
  readonly action = output<TaskTerminalOperation>();

  protected readonly state = computed(() => {
    const { state, keyboard, shared, sessionId, detail } = this.agent();
    switch (state) {
      case 'asking': return `Conversation #${sessionId} wants to run a command`;
      case 'starting': return 'Starting…';
      case 'running':
        if (keyboard === 'agent') return `The agent types here · conversation #${sessionId}`;
        return shared ? `The agent watches · conversation #${sessionId}` : 'You have the keyboard · the agent waits and sees nothing';
      case 'exited': return this.exitCode() === null ? 'The command has ended' : `Exited with code ${this.exitCode()}`;
      case 'stopped': return 'The command was stopped';
      case 'declined': return 'You declined this command';
      case 'failed': return detail ?? 'The command could not be started';
      case 'lost': return detail ?? 'Elevenex stopped while this ran. How it ended is not known.';
    }
  });
}
