import { ChangeDetectionStrategy, Component, Injectable } from '@angular/core';
import type { BackendClientState, TaskReviewWindowContext } from '@elevenex/shared';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../src/app/backend/backend-client.service';
import { SessionChatClient } from '../src/app/backend/session-chat-client.service';
import { ReviewWindowComponent } from '../src/app/task-review/review-window.component';
import { ConnectedWorkspaceFixture } from './connected-workspace-fixture';

@Injectable()
class ReviewWindowFixture extends ConnectedWorkspaceFixture {
  override backendClientState = async (): Promise<BackendClientState> => ({
    revision: 1, scope: { id: 'preview', environment: { kind: 'local' } },
  });
  async taskReviewWindow(): Promise<TaskReviewWindowContext> {
    return { taskId: 11, taskName: 'Make retries safe', comparison: 'branch', repositoryAvailable: true,
      turn: { sessionId: 101, turnId: 'reply' } };
  }
}
@Component({
  selector: 'ex-review-window-demo', imports: [ReviewWindowComponent],
  providers: [BackendClientService, SessionChatClient, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useClass: ReviewWindowFixture }],
  template: '<ex-review-window />', changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReviewWindowDemoComponent {}
