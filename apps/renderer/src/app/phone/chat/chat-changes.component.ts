import { ChangeDetectionStrategy, Component, computed, inject, input, resource, signal } from '@angular/core';
import { isTaskReviewPath, type SessionChatChangesPage, type SessionChatChangeSource } from '@elevenex/shared';
import { IconComponent } from '../../ui';
import { ChatSession } from './chat-session';

interface Comparison {
  readonly source: SessionChatChangeSource;
  readonly revision?: string;
  readonly query?: string;
  readonly offset: number;
  readonly path?: string;
  readonly lineOffset?: number;
}

@Component({
  selector: 'ex-phone-chat-changes',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './chat-changes.component.html',
  styleUrls: ['./panel-content.css', './chat-changes.component.css'],
})
export class ChatChangesComponent {
  readonly turnId = input.required<string>();
  protected readonly session = inject(ChatSession);
  protected readonly comparison = signal<Comparison>({ source: 'net', offset: 0 });
  protected readonly previous = signal<readonly number[]>([]);
  protected readonly lines = signal<readonly number[]>([]);
  protected readonly canOpen = isTaskReviewPath;
  protected readonly wrapped = signal(false);
  protected readonly data = resource({
    params: () => {
      const target = this.session.connected(), turnId = this.turnId(), query = this.comparison();
      return target ? { target, turnId, query } : undefined;
    },
    loader: ({ params, abortSignal }) => this.session.read(params.target, abortSignal, input =>
      this.session.client.changes(input.scopeId, { ...input, turnId: params.turnId, ...params.query })),
  });
  protected readonly line = computed(() => {
    const reply = this.data.value();
    if (!reply?.ok) return undefined;
    const lines = reply.value.content?.lines;
    return lines?.find(row => row.kind === 'add')?.newNumber ?? lines?.find(row => row.newNumber)?.newNumber;
  });
  protected readonly selected = computed(() => {
    const reply = this.data.value();
    return reply?.ok && reply.value.content ? reply.value.files.find(file => file.path === reply.value.content?.path) : null;
  });

  protected reset(source: SessionChatChangeSource, query?: string): void {
    this.previous.set([]);
    this.lines.set([]);
    this.comparison.set({ source, offset: 0, query: query?.trim() || undefined });
  }

  protected page(value: SessionChatChangesPage, next: boolean): void {
    const current = this.comparison(), source = value.content ? this.lines : this.previous;
    const position = value.content ? current.lineOffset ?? 0 : current.offset;
    const target = next ? (value.content ? value.content.nextOffset : value.nextOffset) : source().at(-1);
    if (target == null) return;
    source.update(all => next ? [...all, position] : all.slice(0, -1));
    this.comparison.set({ ...current, revision: value.revision, ...(value.content ? { lineOffset: target } : { offset: target }) });
  }

  protected select(page: SessionChatChangesPage, path?: string): void {
    if (path && !page.files.some(file => file.path === path)) return;
    this.lines.set([]);
    this.comparison.set({ ...this.comparison(), revision: page.revision, path, lineOffset: 0 });
  }
}
