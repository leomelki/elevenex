import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { routePath, type ViewerRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { ToolPageComponent } from '../tools/tool-page.component';
import { AppsComponent } from './apps/apps.component';
import { ArtefactsComponent } from './artefacts/artefacts.component';
import { BrowserComponent } from './browser/browser.component';

@Component({
  selector: 'ex-phone-viewers',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ToolPageComponent, AppsComponent, ArtefactsComponent, BrowserComponent],
  templateUrl: './viewers.component.html',
})
export class ViewersComponent {
  readonly route = input.required<ViewerRoute>();
  private readonly hub = inject(PhoneWorkspace);
  protected readonly names = { artefacts: 'Artefacts', browser: 'Browser', apps: 'Apps' };
  protected readonly visits = computed(() => {
    const route = this.route(), scope = this.hub.scope(), key = routePath(route);
    return scope && this.hub.nav.key() === key && this.hub.task()?.id === route.taskId && !this.hub.error()
      ? [{ route, key: scope + key }] : [];
  });
}
