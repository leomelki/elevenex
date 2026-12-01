import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import type { TaskReviewWindowContext } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { TitleBarComponent } from '../machines';
import { SessionChatReviewComponent } from '../session-chat/session-chat-review.component';
import { IconComponent } from '../ui';
import type { ReviewTarget } from './review-reader';

@Component({
  selector: 'ex-review-window', imports: [TitleBarComponent, IconComponent, SessionChatReviewComponent],
  templateUrl: './review-window.component.html', styleUrl: './review-window.component.css', changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReviewWindowComponent {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly backend = inject(BackendClientService);
  protected readonly context = signal<TaskReviewWindowContext | null>(null);
  protected readonly message = signal('Connecting to the task machine…');
  protected readonly target = computed<ReviewTarget | null>(() => {
    const scope = this.backend.state().scope, context = this.context();
    return scope && context ? { scopeId: scope.id, taskId: context.taskId, ...context.turn } : null;
  });

  constructor() {
    effect(onCleanup => {
      const scope = this.backend.state().scope;
      this.context.set(null);
      this.message.set(scope ? 'Opening review…' : 'Waiting for the task machine to reconnect…');
      if (!scope) return;
      let active = true;
      onCleanup(() => { active = false; });
      const unavailable = () => { if (active) this.message.set('This review is unavailable. Reopen it from the task.'); };
      if (!this.bridge.taskReviewWindow) { unavailable(); return; }
      void this.bridge.taskReviewWindow(scope.id).then(context => {
        if (active && this.backend.state().scope?.id === scope.id && context) this.context.set(context);
        else unavailable();
      }, unavailable);
    });
  }
}
