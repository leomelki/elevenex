import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ARTEFACT_CLIENT } from '../src/app/artefacts';
import { BackendClientService, ELEVENEX_BRIDGE } from '../src/app/backend/backend-client.service';
import { SessionChatLoadingPolicy } from '../src/app/session-chat/session-chat-loading';
import { MachineWorkspaceComponent } from '../src/app/machines/application/machine-workspace.component';
import { IslandNameComponent, TitleBarComponent, TitleIslandComponent, type Machine } from '../src/app/machines';
import { LeadsWorkspaceFixture } from './leads-workspace-fixture';
import { LeadDeliveryFixture } from './lead-delivery-fixture';
import { ProjectJourneyFixture } from './project-journey-fixture';

/** The device opt-in key read by `LeadsPreferenceService`. */
const LEADS_PREFERENCE = 'elevenex.leads.enabled';

/**
 * The production connected workspace with Leads, against an isolated bridge
 * (`LeadsWorkspaceFixture`). `?leads=on` starts opted in; otherwise the
 * opt-in is off, as on a fresh device, so the toggle in project settings can
 * be exercised. Preview-only.
 */
@Component({
  selector: 'ex-leads-workspace-demo',
  imports: [MachineWorkspaceComponent, TitleBarComponent, TitleIslandComponent, IslandNameComponent],
  providers: [
    { provide: LeadsWorkspaceFixture, useFactory: () => {
      const query = inject(ActivatedRoute).snapshot.queryParamMap;
      if (query.get('delivery') === '1') return new LeadDeliveryFixture();
      const scene = query.get('journey');
      return scene ? new ProjectJourneyFixture(scene) : new LeadsWorkspaceFixture();
    } },
    BackendClientService,
    SessionChatLoadingPolicy,
    { provide: ELEVENEX_BRIDGE, useExisting: LeadsWorkspaceFixture },
    { provide: ARTEFACT_CLIENT, useExisting: LeadsWorkspaceFixture },
  ],
  template: `<div class="window" data-modal-window><div class="window-content" data-modal-background><ex-title-bar><ex-title-island label="Machine details"><ex-island-name [machine]="machine" /></ex-title-island></ex-title-bar><ex-machine-workspace [machine]="machine" [active]="true" /></div></div>`,
  styles: `:host { display: flex; flex-direction: column; height: 100%; min-height: 0; } .window, .window-content { flex: 1; display: flex; flex-direction: column; min-height: 0; } ex-machine-workspace { flex: 1; min-height: 0; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadsWorkspaceDemoComponent {
  readonly fixture = inject(LeadsWorkspaceFixture);
  readonly machine: Machine = { id: 'local', name: 'This Mac', kind: 'local', conn: 'live', color: 'pine' };

  constructor() {
    const query = inject(ActivatedRoute).snapshot.queryParamMap;
    if (query.get('leads') === 'on') localStorage.setItem(LEADS_PREFERENCE, 'on');
    else localStorage.removeItem(LEADS_PREFERENCE);
    if (query.get('scale') === '1') this.fixture.seedScale();
    if (query.get('tools') === '1') this.fixture.seedPanelTools();
    if (query.get('threads') === '1') this.fixture.seedThreads(query.get('side') !== 'off');
    if (query.get('switch') === '1') this.fixture.seedProjectSwitch();
    if (query.get('long') === '1') this.fixture.seedLongReply();
    const completion = query.get('completion');
    if (completion === 'done' || completion === 'follow-up') this.fixture.seedGoalCompletion(completion === 'follow-up');
  }
}
