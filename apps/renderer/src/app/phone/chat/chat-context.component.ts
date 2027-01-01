import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, resource } from '@angular/core';
import { isTaskReviewPath, type BackendResult, type SessionChatSlashItem } from '@elevenex/shared';
import { invalidResponse } from '../../backend/http/transport';
import { boolean, list, object, required, text } from '../../backend/http/workspace-values';
import { safeMediaSource, type ConversationMention } from '../../conversation';
import type { ChatSelection } from '../../session-chat/session-chat.store';
import { IconComponent } from '../../ui';
import { safePath, sensitive } from '../code/code-read';
import { ChatSession, type ChatPanel } from './chat-session';

type Context = Extract<ChatPanel, { kind: 'context' }>;
type Tab = Context['tab'];
type FileNames = { paths: readonly string[]; limited: boolean };

function mention(draft: Context): string | undefined {
  return /(?:^|\s)@([^\s@]*)$/.exec(draft.draft.slice(0, draft.start))?.[1];
}

export function fileNames(value: unknown): FileNames {
  const raw = object(value);
  return { paths: list(raw['paths'], 24, entry => {
    const path = text(entry, 4097);
    if (!path.startsWith('/') || path.includes('\\') || !isTaskReviewPath(path.slice(1))) throw invalidResponse();
    return path.slice(1);
  }).filter(path => safePath(path) && !sensitive(path)), limited: boolean(raw['limited']) };
}

@Component({
  selector: 'ex-phone-chat-context',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './chat-context.component.html',
  styleUrls: ['./panel-content.css', './chat-context.component.css'],
})
export class ChatContextComponent {
  readonly context = input.required<Context>();
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  protected readonly uploads = this.session.uploads;
  protected readonly tab = linkedSignal<Tab>(() => this.context().tab);
  protected readonly query = linkedSignal(() => {
    const edit = this.context();
    return this.tab() === 'commands' ? /^\/([\w.:-]*)$/.exec(edit.draft.slice(0, edit.start))?.[1] ?? '' :
      this.tab() === 'mentions' ? mention(edit) ?? '' : '';
  });
  private readonly provider = computed(() => this.chat.state()?.provider);
  private readonly slash = resource({
    params: () => {
      const target = this.session.connected(), provider = this.provider();
      return this.tab() === 'commands' && target && provider ? { target, provider } : undefined;
    },
    loader: ({ params: { target, provider }, abortSignal }) => this.session.read(target, abortSignal,
      input => this.session.client.slash(target.scopeId, { ...input, provider })),
  });
  protected readonly search = linkedSignal({ source: this.tab, computation: () => '' });
  protected readonly files = resource({
    params: () => {
      const target = this.session.connected(), query = this.search();
      return this.tab() === 'files' && target && query ? { target, query } : undefined;
    },
    loader: ({ params, abortSignal }) => this.findFiles(params.target, params.query, abortSignal),
  });
  protected readonly commands = computed(() => {
    const result = this.slash.value();
    const query = this.query().toLocaleLowerCase().trim();
    return result?.ok && result.value.provider === this.provider()
      ? result.value.items.filter(item => (item.token + ' ' + item.label + ' ' + item.description).toLocaleLowerCase().includes(query))
      : [];
  });
  protected readonly commandError = computed(() => {
    const result = this.slash.value();
    return result && !result.ok ? result.error.message : '';
  });
  protected readonly loading = this.slash.isLoading;
  protected readonly conversations = computed(() => {
    const query = this.query().toLocaleLowerCase().trim();
    const present = new Set(this.chat.mentions().map(item => item.id));
    return this.session.hub.store.sessionMentionItems().filter(item =>
      item.kind === 'session' && Number(item.id) !== this.session.target()?.sessionId && !present.has(item.id) &&
      (item.label + ' ' + item.meta).toLocaleLowerCase().includes(query));
  });
  protected readonly photo = safeMediaSource;
  private chooser?: ChatSelection;

  protected retry(): void { this.slash.reload(); }

  protected choose(input: HTMLInputElement): void {
    const target = this.session.connected();
    if (!target || !this.session.writable()) return;
    this.chooser = target;
    input.click();
  }

  protected selected(input: HTMLInputElement): void {
    const target = this.chooser;
    this.chooser = undefined;
    const files = Array.from(input.files ?? []).slice(0, 9);
    input.value = '';
    if (!files.length) return;
    if (!target || !this.session.matches(target) || !this.session.writable() || this.session.panel() !== this.context()) {
      this.session.notify('The connection changed. Choose the files again.');
      return;
    }
    this.uploads.add(files);
  }

  protected add(item: ConversationMention): void {
    const edit = this.context(), query = mention(edit);
    if (this.chat.mentions().length >= 8 || !this.conversations().some(row => row.id === item.id)) return;
    const start = query === undefined ? edit.start : edit.start - query.length - 1;
    if (this.session.insert(edit, '', start, query === undefined ? start : edit.end)) this.chat.addMention(item);
  }

  protected invoke(item: SessionChatSlashItem): void {
    if (!this.commands().includes(item)) return;
    const edit = this.context();
    // A native command belongs at the start. Preserve arguments and all other writing.
    const token = /^\/[\w.:-]*/.exec(edit.draft)?.[0];
    const end = token && edit.start <= token.length ? token.length : 0;
    this.session.insert(edit, item.token + (/^\s/.test(edit.draft.slice(end)) ? '' : ' '), 0, end);
  }

  protected addPath(path: string): void {
    const files = this.files.value();
    if (!files?.ok || !files.value.paths.includes(path)) return;
    // Files are plain task-relative references. Only session mentions create snapshots.
    this.session.insert(this.context(), path + ' ');
  }

  private async findFiles(target: ChatSelection, query: string, signal: AbortSignal): Promise<BackendResult<FileNames>> {
    const engine = this.session.hub.connection.engine;
    const root = await engine.request(target, { kind: 'code' }, value => {
      const row = object(value);
      if (row['taskId'] !== target.taskId) throw invalidResponse();
      return required(row['identity'], 1024);
    }, { signal });
    if (!root.ok) return root;
    if (signal.aborted || !this.session.matches(target)) return { ok: false, error: {
      code: 'stale-scope', message: 'Reopen this task to search for files.',
    } };
    return engine.request(target, { kind: 'code', operation: 'filenames', body: { identity: root.value, query, limit: 24 } },
      fileNames, { signal, limit: 256 * 1024 });
  }
}
