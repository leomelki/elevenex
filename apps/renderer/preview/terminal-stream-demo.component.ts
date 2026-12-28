import { ChangeDetectionStrategy, Component, Injectable, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Subject } from 'rxjs';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../src/app/backend/backend-client.service';
import { TaskTerminalComponent, type TerminalBrowserState } from '../src/app/task-terminal';
import { TerminalEngineFixture, terminalRow } from './terminal-engine-fixture';

@Injectable()
class TerminalPlatform extends TerminalEngineFixture {
  readonly state = signal({ revision: 1, scope: { id: 'terminal-preview' } });
  readonly changes = new Subject<number>();
  override changed = (task: number): void => { this.changes.next(task); };
}
const handle = 'c2932145-6510-4b6c-a2bf-029f5536081b';

/** `?agent=asking|running` shows a terminal of an agent, `?share` offers the person's own to one. */
@Component({
  selector: 'ex-terminal-stream-demo',
  imports: [TaskTerminalComponent],
  providers: [TerminalPlatform, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useExisting: TerminalPlatform },
    { provide: BackendClientService, useExisting: TerminalPlatform }],
  template: '<ex-task-terminal [selection]="selection" [visible]="visible()" [changes]="platform.changes" [sessionId]="sessionId" sessionTitle="Fix login redirect" [browserState]="browserState()" (browserRequested)="openBrowser($event.terminalId)" (browserCopyRequested)="copyBrowser($event.terminalId)" />',
  styles: ':host { display: flex; height: 100%; min-height: 0; padding: var(--space-2); } ex-task-terminal { flex: 1; min-width: 0; }',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TerminalStreamDemoComponent {
  readonly platform = inject(TerminalPlatform);
  readonly selection = { scopeId: 'terminal-preview', taskId: 1 };
  private readonly query = inject(ActivatedRoute).snapshot.queryParamMap;
  readonly sessionId = this.query.has('share') ? 7 : null;
  readonly visible = signal(!this.query.has('closed'));
  readonly browserState = signal<TerminalBrowserState | null>(null);
  readonly browserOpens = signal(0);
  readonly copiedUrl = signal('');
  constructor() {
    const agent = this.query.get('agent');
    if (!agent) return;
    const asking = agent === 'asking';
    this.platform.open(terminalRow(1, { title: 'Development server', command: 'pnpm dev --host', status: asking ? 'starting' : 'running', alive: !asking, integration: 'disabled',
      agent: { handle, sessionId: 7, state: asking ? 'asking' : 'running', keyboard: 'agent', shared: false, proposal: asking ? 'pnpm dev --host' : null, detail: null } }),
    asking ? '' : '> pnpm dev\r\nStarting development server…\r\nWatching for changes.\r\n');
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
