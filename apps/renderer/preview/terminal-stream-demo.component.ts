import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../src/app/backend/backend-client.service';
import { TaskTerminalComponent, type TerminalBrowserState } from '../src/app/task-terminal';
import { TerminalStreamFixture } from './terminal-stream-fixture';

@Component({
  selector: 'ex-terminal-stream-demo',
  imports: [TaskTerminalComponent],
  providers: [TerminalStreamFixture, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useExisting: TerminalStreamFixture },
    { provide: BackendClientService, useExisting: TerminalStreamFixture }],
  template: '<ex-task-terminal [selection]="selection" [visible]="visible()" [sessionId]="sessionId" sessionTitle="Fix login redirect" [browserState]="browserState()" (browserRequested)="openBrowser($event.terminalId)" (browserCopyRequested)="copyBrowser($event.terminalId)" />',
  styles: ':host { display: flex; height: 100%; min-height: 0; padding: var(--space-2); } ex-task-terminal { flex: 1; min-width: 0; }',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TerminalStreamDemoComponent {
  readonly platform = inject(TerminalStreamFixture);
  readonly selection = { scopeId: 'terminal-preview', taskId: 1 };
  /** `?share` advertises sharing to the selected conversation. */
  readonly sessionId = 7;
  readonly visible = signal(!inject(ActivatedRoute).snapshot.queryParamMap.has('closed'));
  readonly browserState = signal<TerminalBrowserState | null>(null);
  readonly browserOpens = signal(0);
  readonly copiedUrl = signal('');
  constructor() {
    const query = inject(ActivatedRoute).snapshot.queryParamMap;
    this.platform.sharing = query.has('share');
    const agent = query.get('agent');
    if (agent !== null) this.platform.startAgent(agent === 'legacy');
  }
  openBrowser(terminalId: number): void {
    this.browserOpens.update(count => count + 1);
    this.browserState.set({ terminalId, busy: false, error: '', url: 'http://127.0.0.1:24766/' });
  }
  copyBrowser(terminalId: number): void {
    this.copiedUrl.set('http://127.0.0.1:24766/');
    this.browserState.set({ terminalId, busy: false, error: '', url: this.copiedUrl(), copied: true });
  }
}
