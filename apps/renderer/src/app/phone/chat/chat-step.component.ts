import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import {
  ToolContentComponent, agentSenderTitle, stepIcon, stepVerb,
  type ToolDetailsInspection, type ToolImageResolver, type WorkStep,
} from '../../conversation';
import { IconComponent, StatusGlyphComponent } from '../../ui';
import { ChatMediaComponent } from './chat-media.component';
import { ChatMarkdownComponent } from './chat-markdown.component';
import { ChatSession } from './chat-session';

@Component({
  selector: 'ex-phone-chat-step',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ChatMarkdownComponent, ChatMediaComponent, ToolContentComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './chat-step.component.html',
  styleUrl: './chat-step.component.css',
})
export class ChatStepComponent {
  readonly step = input.required<WorkStep>();
  readonly resolveMedia = input(true);
  protected readonly session = inject(ChatSession);
  protected readonly open = signal(false);
  protected readonly verb = stepVerb;
  protected readonly icon = stepIcon;
  protected readonly senderTitle = agentSenderTitle;
  protected readonly inspection = signal<ToolDetailsInspection | undefined>(undefined);
  protected readonly images = signal<ToolImageResolver | undefined>(undefined);
  protected readonly evidence = computed(() => {
    const reply = this.inspection()?.state();
    return reply?.status === 'ready' ? reply.evidence : this.step();
  });
  private readonly deferred = computed(() => this.open() ? this.step().deferredTool : undefined);
  private readonly photos = computed(() => this.open() ? this.step().images : undefined);

  constructor() {
    effect(onCleanup => {
      const source = this.deferred(), provider = this.session.chat.tools.provider();
      const controller = new AbortController();
      this.inspection.set(source && provider ? untracked(() => provider(source, controller.signal)) : undefined);
      onCleanup(() => controller.abort());
    });
    effect(onCleanup => {
      const files = this.photos(), provider = this.session.media.toolImages();
      const controller = new AbortController();
      this.images.set(files?.length && provider ? untracked(() => provider(files, controller.signal)) : undefined);
      onCleanup(() => controller.abort());
    });
  }
}
