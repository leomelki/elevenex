import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { routePath, type TerminalRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { ToolPageComponent } from '../tools/tool-page.component';
import { TerminalWorkspaceComponent } from './terminal-workspace.component';

@Component({
  selector: 'ex-phone-terminal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ToolPageComponent, TerminalWorkspaceComponent],
  templateUrl: './terminal.component.html',
})
export class TerminalComponent {
  readonly route = input.required<TerminalRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  // A leaving page may still be animating. Destroy the viewer immediately on
  // navigation, even between two runs of the same task.
  protected readonly target = computed(() => {
    const route = this.route(), scopeId = this.hub.scope(), task = this.hub.task();
    const path = routePath(route);
    if (!scopeId || task?.id !== route.taskId || task.state !== 'ready' ||
        this.hub.error() || this.hub.nav.key() !== path) return [];
    return [{ key: scopeId + path, path, scopeId, taskId: route.taskId, runId: route.runId }];
  });
}
