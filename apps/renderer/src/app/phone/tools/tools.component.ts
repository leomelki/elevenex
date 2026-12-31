import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { IconComponent } from '../../ui';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { routePath, type PhoneRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { TaskSearch } from '../threads/thread-directory';

const tools = [
  { screen: 'changes', icon: 'changes', title: 'Changes', note: 'Review the working tree' },
  { screen: 'files', icon: 'code', title: 'Files', note: 'Browse the checkout' },
  { screen: 'terminal', icon: 'terminal', title: 'Terminal', note: 'Shells and scripts' },
  { screen: 'git', icon: 'branch', title: 'Git', note: 'Branch and sync status' },
  { screen: 'browser', icon: 'globe', title: 'Browser', note: 'Pages open in this task' },
  { screen: 'apps', icon: 'window', title: 'Apps', note: 'Programs and devices' },
  { screen: 'artefacts', icon: 'layers', title: 'Artefacts', note: 'Saved documents and images' },
] as const;

@Component({
  selector: 'ex-phone-tools',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [TaskSearch],
  imports: [PhonePageComponent, IconComponent, PhoneMarkComponent],
  templateUrl: './tools.component.html',
  styleUrl: './tools.component.css',
})
export class ToolsComponent {
  readonly route = input.required<Extract<PhoneRoute, {screen: 'switch' | 'tools'}>>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly nav = this.hub.nav;
  protected readonly search = inject(TaskSearch);
  protected readonly groups = [{ title: 'Workspace', tools: tools.slice(0, 4) }, { title: 'Preview', tools: tools.slice(4) }];
  protected readonly choices = computed(() => this.search.query().trim().length >= 2 ? this.search.rows() :
    this.hub.store.taskRows().filter(task => task.state !== 'finished' && task.name.toLocaleLowerCase().includes(this.search.query().trim().toLocaleLowerCase())));
  protected readonly recent = computed(() => this.nav.recent().flatMap(route => {
    if (!('taskId' in route) || !route.taskId) return [];
    const task = this.hub.store.taskRecord(route.taskId);
    const tool = tools.find(item => item.screen === route.screen);
    const thread = route.screen === 'thread' ? this.hub.store.conversations().get(route.taskId)?.rows.find(item => item.id === route.sessionId) : null;
    const label = 'path' in route && route.path || thread?.name || tool?.title || 'Conversation';
    return [{ route, key: routePath(route), label, icon: tool?.icon ?? 'chat', name: task?.name || 'Task #' + route.taskId }];
  }).slice(0, 5));
  protected readonly thread = computed(() => this.nav.lastThread(this.route().taskId ?? 0));
}
