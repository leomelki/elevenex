import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../src/app/backend/backend-client.service';
import { SessionChatLoadingPolicy } from '../src/app/session-chat/session-chat-loading';
import { MachineAppComponent } from '../src/app/machines/application/machine-app.component';
import { ButtonComponent } from '../src/app/ui';
import { MachineStartupFixture } from './machine-startup-fixture';

@Component({
  selector: 'ex-machine-startup-demo',
  host: { '[class.standalone]': 'standalone' },
  imports: [MachineAppComponent, ButtonComponent],
  providers: [MachineStartupFixture, BackendClientService, SessionChatLoadingPolicy, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useExisting: MachineStartupFixture }],
  template: `<div class="controls" aria-label="Platform fixture controls"><span>Production machine flow · controlled platform</span><button exButton size="sm" (click)="platform.ready()">Ready</button><button exButton size="sm" (click)="platform.challenge()">Trust</button><button exButton size="sm" (click)="platform.challenge('credential')">Sign in</button><button exButton size="sm" (click)="platform.fail()">Fail</button><button exButton size="sm" (click)="platform.fail(true)">Key changed</button><button exButton size="sm" (click)="platform.recover()">Lose connection</button><button exButton size="sm" (click)="platform.needsWindowsSignIn()">No Windows sign-in</button><button exButton size="sm" (click)="platform.needsEngineUpload()">No engine download</button><button exButton size="sm" (click)="platform.transferEngine('upload', 0.4, true)">Uploading</button><button exButton size="sm" [attr.aria-pressed]="platform.desktopSignedIn" (click)="platform.desktopSignedIn = !platform.desktopSignedIn">Windows signed in: {{ platform.desktopSignedIn ? 'yes' : 'no' }}</button></div><ex-machine-app />`,
  styles: `.controls { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2); flex-wrap: wrap; } span { margin-right: auto; font-size: var(--text-caption-size); color: var(--ink-muted); }
    :host(.standalone) .controls { display: none; }
    :host(:not(.standalone)) ex-machine-app { height: calc(100dvh - 120px); }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MachineStartupDemoComponent {
  readonly platform = inject(MachineStartupFixture);
  readonly standalone = inject(ActivatedRoute).snapshot.queryParamMap.has('standalone');
  constructor() {
    this.platform.previewConnect({ phase: 'signed-out', devices: [] });
    if (this.standalone) {
      this.platform.setLocal({ phase: 'idle', version: null });
      this.platform.previewUpdate({ phase: 'current', nextBuild: null });
    }
  }
}
