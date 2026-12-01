import { ChangeDetectionStrategy, Component, Injectable } from '@angular/core';
import type { BackendClientState, TaskReviewWindowContext, TaskTerminal, TaskTerminalList, TaskTerminalOutput } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../src/app/backend/backend-client.service';
import { SessionChatClient } from '../src/app/backend/session-chat-client.service';
import { ReviewWindowComponent } from '../src/app/task-review/review-window.component';
import { ConnectedWorkspaceFixture } from './connected-workspace-fixture';

@Injectable()
class ReviewWindowFixture extends ConnectedWorkspaceFixture {
  override backendClientState = async (): Promise<BackendClientState> => ({
    revision: 1, scope: { id: 'preview', environment: { kind: 'local' } },
  });
  private lintCompleted = false;
  private readonly lint: TaskTerminal = { id: 21, taskId: 11, title: 'lint', cwd: '/task', branch: 'fix/idempotent-retries',
    generation: 'preview-lint', sequence: 0, alive: true, status: 'running', command: 'pnpm run lint', exitCode: null, port: null, canRerun: false };
  async taskTerminalList() {
    const value: TaskTerminalList = { taskId: 11, terminals: this.lintCompleted ? [this.lint] : [], limit: 16,
      scripts: [{ id: 'lint', name: 'lint', cmd: 'pnpm run lint' }] };
    return { ok: true as const, value };
  }
  async taskTerminalCreate() { this.lintCompleted = true; return { ok: true as const, value: this.lint }; }
  async taskTerminalRead() {
    const value: TaskTerminalOutput = { terminal: { ...this.lint, alive: false, status: 'failed', exitCode: 1 }, generation: this.lint.generation,
      from: 0, next: 1, data: 'src/payments/retry.ts\n  24:34  error  Trailing spaces not allowed  no-trailing-spaces\n\n1 error', gap: false, more: false };
    return { ok: true as const, value };
  }
  async taskReviewWindow(): Promise<TaskReviewWindowContext> {
    return { taskId: 11, taskName: 'Make retries safe', comparison: 'branch', repositoryAvailable: true,
      turn: { sessionId: 101, turnId: 'reply' } };
  }
}
@Component({
  selector: 'ex-review-window-demo', imports: [ReviewWindowComponent],
  providers: [BackendClientService, SessionChatClient, { provide: ELEVENEX_BRIDGE, useClass: ReviewWindowFixture }],
  template: '<ex-review-window />', changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReviewWindowDemoComponent {}
