import { DestroyRef, inject, signal } from '@angular/core';
import { parseTaskArtefactLink } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadsStore } from './leads.store';

// Summaries are native buttons. Keep link labels without nesting interactive Markdown inside them.
export function excerpt(text: string): string {
  return text.slice(0, 500).replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[\s#>]+/, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
}

/** Published messages and saved walkthroughs share the same link permissions. */
export class LeadPublicContent {
  private readonly workspace = inject(WorkspaceStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly tools = inject(PanelToolIntents);
  private readonly leads = inject(LeadsStore);
  private readonly destroy = inject(DestroyRef);
  private timer?: ReturnType<typeof setTimeout>;
  private revision = 0;
  readonly copied = signal<string | null>(null);
  readonly notice = signal('');

  constructor(private readonly leadId: () => number, private readonly active: () => boolean) {
    this.destroy.onDestroy(() => this.reset());
  }

  reset(): void {
    this.revision++;
    clearTimeout(this.timer);
    this.copied.set(null);
    this.notice.set('');
  }

  async copy(text: string): Promise<void> {
    this.reset();
    const revision = this.revision;
    try {
      await this.bridge.writeClipboardText(text);
      if (revision !== this.revision) return;
      this.copied.set(text);
      this.notice.set('Copied');
      this.timer = setTimeout(() => this.reset(), 1800);
    } catch { if (revision === this.revision) this.notice.set('Could not copy this text.'); }
  }

  open(value: string): void {
    const address = parseTaskArtefactLink(value), detail = this.leads.selectedDetail(), scope = this.leads.scopeId();
    if (!this.active() || detail?.id !== this.leadId()) return;
    if (address) {
      if (scope && this.workspace.taskArtefactsAvailable() &&
        (address.taskId === detail.checkoutWorkspaceId || detail.entries.some(entry => entry.taskId === address.taskId))) {
        this.tools.openArtefact(scope, address);
      } else this.notice.set('Open the task that published this artefact on its machine.');
      return;
    }
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
        window.open(url.href, '_blank', 'noopener,noreferrer');
        return;
      }
    } catch { /* Relative file and page references need a task context. */ }
    this.notice.set('Open the original task to view this link.');
  }
}
