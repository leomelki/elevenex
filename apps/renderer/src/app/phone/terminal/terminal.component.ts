import { ChangeDetectionStrategy, Component, computed, inject, input, resource } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { taskTerminalList } from '@elevenex/shared';
import { invalidResponse } from '../../backend/http/transport';
import { IconComponent } from '../../ui';
import type { TerminalRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { ToolPageComponent } from '../tools/tool-page.component';

@Component({
  selector: 'ex-phone-terminal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ToolPageComponent, IconComponent],
  templateUrl: './terminal.component.html',
})
export class TerminalComponent {
  readonly route = input.required<TerminalRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly list = resource({
    params: () => {
      const scopeId = this.hub.scope(), taskId = this.route().taskId;
      return scopeId && this.hub.task()?.id === taskId ? { scopeId, taskId } : undefined;
    },
    loader: ({ params, abortSignal }) => this.hub.connection.engine.request(params, { kind: 'terminals' }, data => {
      const result = taskTerminalList(data);
      if (result.terminals.some(item => item.taskId !== params.taskId)) throw invalidResponse();
      return result;
    }, { signal: abortSignal, limit: 4 * 1024 * 1024 }),
  });
  protected readonly shown = computed(() => {
    const run = this.route().runId, result = this.list.value();
    return result?.ok ? result.value.terminals.filter(item => !run || run === item.agent?.handle || run === item.generation) : [];
  });

  constructor() {
    this.hub.store.terminalChanges.pipe(takeUntilDestroyed()).subscribe(taskId => {
      if (taskId === this.route().taskId) this.list.reload();
    });
  }
}
