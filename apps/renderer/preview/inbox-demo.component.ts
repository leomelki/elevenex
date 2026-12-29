import { ChangeDetectionStrategy, Component, afterRenderEffect, inject, viewChild } from '@angular/core';
import { ARTEFACT_CLIENT } from '../src/app/artefacts';
import { BACKEND_API, BackendClientService, ELEVENEX_BRIDGE } from '../src/app/backend/backend-client.service';
import { IslandNameComponent, TitleBarComponent, TitleIslandComponent, type Machine } from '../src/app/machines';
import { MachineWorkspaceComponent } from '../src/app/machines/application/machine-workspace.component';
import { InboxFixture } from './inbox-fixture';

@Component({
  selector: 'ex-inbox-demo',
  imports: [MachineWorkspaceComponent, TitleBarComponent, TitleIslandComponent, IslandNameComponent],
  providers: [
    InboxFixture, BackendClientService,
    { provide: BACKEND_API, useExisting: InboxFixture }, { provide: ELEVENEX_BRIDGE, useExisting: InboxFixture },
    { provide: ARTEFACT_CLIENT, useExisting: InboxFixture },
  ],
  host: { 'data-modal-window': '' },
  template: `<div data-modal-background>
    <ex-title-bar><ex-title-island label="Machine details"><ex-island-name [machine]="machine" /></ex-title-island></ex-title-bar>
    <ex-machine-workspace [machine]="machine" [active]="true" />
  </div>`,
  styles: `:host, div { display: flex; flex-direction: column; min-height: 0; height: 100%; }
    ex-machine-workspace { flex: 1; min-height: 0; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxDemoComponent {
  readonly fixture = inject(InboxFixture);
  readonly machine: Machine = { id: 'local', name: 'This computer', kind: 'local', conn: 'live', color: 'pine' };
  private readonly workspace = viewChild.required(MachineWorkspaceComponent);
  constructor() {
    let entered = false;
    afterRenderEffect(() => {
      if (!entered && this.workspace().store.inboxAvailable()) {
        entered = true;
        this.workspace().inbox.open.set(true);
      }
    });
  }
}
