import { ChangeDetectionStrategy, Component, computed, inject, input, output, resource, signal } from '@angular/core';
import type { TaskTerminal, WorkspaceSession } from '@elevenex/shared';
import { IconComponent } from '../../ui';
import type { PhoneTarget } from '../host/phone-engine';
import { PhoneWorkspace } from '../phone-workspace';
import { sharing, type TerminalRequest } from './terminal-actions';

@Component({
  selector: 'ex-phone-terminal-share',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './terminal-share.component.html',
  styles: ':host { display: grid; align-content: start; gap: var(--space-4); grid-template-columns: minmax(0, 1fr); }',
})
export class TerminalShareComponent {
  readonly target = input.required<PhoneTarget>();
  readonly row = input.required<TaskTerminal>();
  readonly request = output<TerminalRequest>();
  private readonly hub = inject(PhoneWorkspace);
  protected readonly cursor = signal<string | undefined>(undefined);
  protected readonly selected = signal<number | null>(null);
  protected readonly sessions = resource({
    params: () => this.cursor() ?? '',
    loader: ({ params }) => this.hub.api.workspaceSessions(this.target().scopeId, {
      taskId: this.target().taskId, view: 'roots', limit: 20, cursor: params || undefined,
    }),
  });
  protected readonly choices = computed(() => {
    const { taskId } = this.target(), result = this.sessions.value();
    const rows = new Map<number, WorkspaceSession>();
    const add = (session: WorkspaceSession) => {
      if (session.taskId === taskId && session.status !== 'archived' && !session.archivedAt) rows.set(session.id, session);
    };
    if (!this.cursor()) {
      // Include a conversation reached from a nested chat, even if it is outside the first page of roots.
      const current = this.hub.nav.lastThread(taskId);
      const known = this.hub.store.conversations().get(taskId)?.rows ?? [];
      const recent = known.find(session => session.id === current?.sessionId);
      if (recent) add(recent);
      for (const session of known.slice(0, 20)) if (session.parentSessionId) add(session);
    }
    if (result?.ok) result.value.items.forEach(add);
    return [...rows.values()];
  });
  protected readonly conversation = computed(() => this.choices().find(session => session.id === this.selected()));
  protected readonly share = sharing;
}
