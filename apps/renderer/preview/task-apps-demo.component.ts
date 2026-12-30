import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import type {
  BackendClientError, BackendResult, ElevenexBridge, TaskAppAction, TaskAppPrinted, TaskAppProblem, TaskAppRefusal, TaskAppRun, TaskAppSaid,
  TaskAppSight, TaskAppView,
} from '@elevenex/shared';
import { Subject } from 'rxjs';
import { ELEVENEX_BRIDGE } from '../src/app/backend/backend-client.service';
import { TaskAppsComponent } from '../src/app/task-apps';

const run: TaskAppRun = {
  id: '79899b23-e16c-435d-9a57-22b0c5b407ce', taskId: 41, sessionId: 7, name: 'Elevenex Desktop', command: ['pnpm', 'run', 'desktop:dev'], folder: null,
  state: 'running', problem: null, detail: null, exitCode: null, window: true, createdAt: '2026-12-28T10:00:00.000Z', endedAt: null,
};

/** Stands in for the desktop. Captures deliver real encoded pictures through it. */
class AppsFixture implements Partial<ElevenexBridge> {
  runs: readonly TaskAppRun[] = [run];
  readonly changes = new Subject<number>();
  readonly said: TaskAppSaid[] = [];
  /** How many views were opened. */
  views = 0;
  /** The number of the last picture that was painted. */
  get receipts(): number { return this.said.reduce((last, message) => 'seen' in message ? message.seen : last, 0); }
  private receive?: (shown: Uint8Array | string | null) => void;
  /** Failures the next calls return, so captures can show recovery. */
  readFailure: BackendClientError | null = null;
  logsFailure: BackendClientError | null = null;
  actionFailure: BackendClientError | null = null;
  output = 'Renderer ready.\nListening for changes.\n';

  setRun(change: Partial<TaskAppRun>): void {
    this.runs = [{ ...run, ...change }];
    this.changes.next(run.taskId);
  }
  ask(problem: TaskAppProblem | null = null): void { this.setRun({ state: 'asking', window: null, problem }); }

  async taskAppList(): Promise<BackendResult<readonly TaskAppRun[]>> {
    return this.readFailure ? { ok: false, error: this.readFailure } : { ok: true, value: this.runs };
  }
  async taskAppOutput(_scope: string, _task: number, _run: string, after: number | null): Promise<BackendResult<TaskAppPrinted>> {
    if (this.logsFailure) return { ok: false, error: this.logsFailure };
    return { ok: true, value: { text: this.output.slice(after ?? 0), next: this.output.length, more: false, gap: false } };
  }
  async taskAppAct(_scope: string, _task: number, _run: string, action: TaskAppAction): Promise<BackendResult<TaskAppRun | null>> {
    if (this.actionFailure) return { ok: false, error: this.actionFailure };
    if (action === 'again') return { ok: true, value: { ...run, id: '1c1fb0a5-7f7a-4c55-9f0e-1b1fd2a0a111', state: 'starting', window: null } };
    const state = ({ allow: 'starting', decline: 'declined', stop: 'stopped' } as const)[action as 'allow' | 'decline' | 'stop'];
    if (state) this.setRun({ state });
    return { ok: true, value: null };
  }
  taskAppView(_scope: string, _task: number, _run: string, receive: (shown: Uint8Array | string | null) => void): TaskAppView {
    this.views++;
    this.receive = receive;
    return { send: message => { this.said.push(message); }, close: () => { if (this.receive === receive) this.receive = undefined; } };
  }
  async taskAppPopOut(): Promise<void> { /* The preview has one window. */ }
  async writeClipboardText(): Promise<void> { /* The preview does not write to the clipboard. */ }

  show(sight: TaskAppSight, detail: string | null = null): void { this.receive?.(JSON.stringify({ sight, detail })); }
  refuse(why: TaskAppRefusal): void { this.receive?.(JSON.stringify({ refused: why })); }
  disconnect(): void { this.receive?.(null); }
  deliver(data: Uint8Array, number: number, { width, height } = { width: 640, height: 400 }, key = true, scene = 1): void {
    const packet = new Uint8Array(13 + data.length), view = new DataView(packet.buffer);
    view.setUint32(0, number); view.setUint32(4, scene); view.setUint16(8, width); view.setUint16(10, height); view.setUint8(12, Number(key));
    packet.set(data, 13);
    this.receive?.(packet);
  }
}
@Component({
  selector: 'ex-task-apps-demo', imports: [TaskAppsComponent], providers: [AppsFixture, { provide: ELEVENEX_BRIDGE, useExisting: AppsFixture }],
  template: '<ex-task-apps scopeId="preview" [taskId]="41" [changes]="fixture.changes" [machine]="machine()" [remote]="remote()" [backgroundSession]="backgroundSession()" (desktopSessionRequested)="desktopSessionRequests.update(count => count + 1)" />',
  styles: ':host { display: flex; max-width: 800px; height: 100%; margin: auto; border-inline: 1px solid var(--line); background: var(--surface); }',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TaskAppsDemoComponent {
  readonly fixture = inject(AppsFixture);
  readonly machine = signal('Development server');
  readonly remote = signal(true);
  /** A Windows engine started without the desktop session. */
  readonly backgroundSession = signal(false);
  readonly desktopSessionRequests = signal(0);
}
