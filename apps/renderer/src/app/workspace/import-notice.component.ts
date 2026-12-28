import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import type { ImportedData } from '@elevenex/shared';
import { BackendClientService } from '../backend/backend-client.service';
import { ToastComponent } from '../ui';

const STORAGE_KEY = 'elevenex.import-notice';
const amount = (count: number, one: string, more = one + 's') => count ? [`${count} ${count === 1 ? one : more}`] : [];
const list = (words: readonly string[]) => new Intl.ListFormat('en').format(words);

/** What a person reads about it. */
export function describeImport(data: ImportedData): { readonly title: string; readonly detail: string } {
  if (data.failed !== undefined) return {
    title: 'Your earlier projects are not here yet',
    detail: `${data.failed} They are unchanged in ${data.from}. Elevenex tries again when it starts, until you create a project.`,
  };
  const came = [
    ...amount(data.projects, 'project'), ...amount(data.openTasks, 'open task'),
    ...amount(data.closedTasks, 'closed task'), ...amount(data.conversations, 'conversation'),
  ];
  const left = data.left.map(({ what, count }) => `${count} ${what}`);
  return {
    title: 'Your earlier work is here',
    detail: `${list(came)}.` + (left.length ? ` Not carried over: ${list(left)}. The old files are unchanged in ${data.from}.` : ''),
  };
}

/** Says once what came over from the earlier version. */
@Component({
  selector: 'ex-import-notice',
  imports: [ToastComponent],
  template: `
    @if (notice(); as notice) {
      <ex-toast [title]="notice.title" [detail]="notice.detail" [duration]="30000"
        [tone]="failed() ? 'danger' : 'normal'" (dismissed)="dismiss()" />
    }
  `,
  styles: `
    :host { position: fixed; bottom: var(--space-6); left: 50%; transform: translateX(-50%); z-index: 80; }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ImportNoticeComponent {
  private readonly client = inject(BackendClientService);
  private readonly storage = inject(DOCUMENT).defaultView?.localStorage;
  private readonly data = signal<ImportedData | undefined>(undefined);
  protected readonly failed = computed(() => this.data()?.failed !== undefined);
  protected readonly notice = computed(() => {
    const data = this.data();
    // Somebody who opened the earlier version and never used it has nothing to be told.
    return data && (data.failed !== undefined || data.projects) ? describeImport(data) : undefined;
  });

  constructor() {
    const scope = computed(() => this.client.state().scope?.id);
    effect(() => {
      const id = scope();
      untracked(() => {
        this.data.set(undefined);
        if (id) void this.ask(id);
      });
    });
  }

  private async ask(scope: string): Promise<void> {
    const info = await this.client.info();
    if (!info.ok || !info.value.imported || this.client.state().scope?.id !== scope) return;
    if (!this.seen().includes(info.value.imported.at)) this.data.set(info.value.imported);
  }

  protected dismiss(): void {
    const data = this.data();
    this.data.set(undefined);
    if (!data) return;
    // One per machine this app was connected to. A failure to save only means that it is said again.
    try { this.storage?.setItem(STORAGE_KEY, JSON.stringify([...this.seen(), data.at].slice(-50))); } catch { /* Said again next time. */ }
  }

  private seen(): readonly unknown[] {
    try {
      const value: unknown = JSON.parse(this.storage?.getItem(STORAGE_KEY) ?? '[]');
      return Array.isArray(value) ? value : [];
    } catch { return []; }
  }
}
