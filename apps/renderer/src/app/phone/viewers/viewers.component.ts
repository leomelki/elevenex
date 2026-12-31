import { ChangeDetectionStrategy, Component, inject, input, resource } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { isTaskArtefactId, taskAppRuns, type BackendResult } from '@elevenex/shared';
import { invalidResponse } from '../../backend/http/transport';
import { id, list, object, required, text } from '../../backend/http/workspace-values';
import { IconComponent } from '../../ui';
import type { PhoneTarget } from '../host/phone-engine';
import type { ViewerRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { ToolPageComponent } from '../tools/tool-page.component';

interface ViewerItem { readonly title: string; readonly detail: string; readonly target: ViewerRoute; readonly content?: string }

@Component({
  selector: 'ex-phone-viewers',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ToolPageComponent, IconComponent],
  templateUrl: './viewers.component.html',
  styles: 'pre { font: 400 .875rem/1.55 var(--font-mono); white-space: pre-wrap; }',
})
export class ViewersComponent {
  readonly route = input.required<ViewerRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly names = { artefacts: 'Artefacts', browser: 'Browser', apps: 'Apps' };
  protected readonly list = resource({
    params: () => {
      const scopeId = this.hub.scope(), route = this.route();
      return scopeId && this.hub.task()?.id === route.taskId ? { scopeId, route } : undefined;
    },
    loader: ({ params, abortSignal }) => this.load({ scopeId: params.scopeId, taskId: params.route.taskId }, params.route, abortSignal),
  });

  constructor() {
    this.hub.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      const route = this.route();
      if (change.reset || (route.screen === 'apps' ? change.apps : change.artefacts).includes(route.taskId)) this.list.reload();
    });
  }

  private load(target: PhoneTarget, route: ViewerRoute, signal: AbortSignal): Promise<BackendResult<readonly ViewerItem[]>> {
    const { taskId } = route, engine = this.hub.connection.engine;
    const options = { signal, limit: 6 * 1024 * 1024 };
    if (route.screen === 'apps') {
      return engine.request<readonly ViewerItem[]>(target, { kind: 'apps' }, value => taskAppRuns(value, taskId)
        .filter(run => !route.runId || route.runId === run.id).map(run => ({
          title: run.name, detail: run.state, target: { screen: 'apps', taskId, runId: run.id },
          content: route.runId ? run.detail || run.command.join(' ') : undefined,
        })), options);
    }
    if (route.screen === 'browser') {
      return engine.request<readonly ViewerItem[]>(target, { kind: 'browser' }, value => {
        const raw = object(value);
        if (raw['taskId'] !== taskId || raw['privacy'] !== 'content-withheld') throw invalidResponse();
        return list(raw['tabs'], 12, value => {
          const tab = object(value), tabId = required(tab['id'], 160);
          return { title: text(tab['title'], 4096) || 'New tab', detail: tabId === raw['active'] ? 'Active' : 'Open',
            target: { screen: 'browser' as const, taskId, tabId }, content: route.tabId === tabId ? text(tab['url'], 32_768) : undefined };
        }).filter(row => !route.tabId || row.target.tabId === route.tabId);
      }, options);
    }
    return engine.request<readonly ViewerItem[]>(target, { kind: 'artefacts', id: route.id, revision: route.revision }, value => {
      const raw = object(value);
      if (!route.id && raw['taskId'] !== taskId) throw invalidResponse();
      return list(route.id ? [raw['artefact']] : raw['items'], 100, item => {
        const row = object(item), key = row['id'], revision = id(row['revision']);
        if (row['taskId'] !== taskId || !isTaskArtefactId(key) || route.id && route.id !== key ||
            route.revision && route.revision !== revision) throw invalidResponse();
        const format = required(row['format'], 64);
        return {
          title: required(row['title'], 4096), detail: format + ' · Revision ' + revision,
          target: { screen: 'artefacts', taskId, id: key, revision },
          // No page execution or unconfined media in the trusted phone document.
          content: route.id ? (format === 'image' ? 'Open the image on your computer.' : text(raw['content'], 2 * 1024 * 1024)) : undefined,
        };
      });
    }, options);
  }
}
