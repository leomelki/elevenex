import { ChangeDetectionStrategy, Component, DestroyRef, inject, input, output, signal } from '@angular/core';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { MarkdownComponent } from '../conversation';
import { InboxActions } from './inbox-actions';

export type InboxSource = { readonly kind: 'session' | 'changes' } | { readonly kind: 'link' | 'file'; readonly value: string };

/** No raw HTML, embedded frames or media resolver. The workspace handles explicit open requests. */
@Component({
  selector: 'ex-inbox-prose',
  imports: [MarkdownComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<ex-markdown [source]="text()" [copiedCode]="copied()" (copyCode)="copy($event)"
    (openFile)="source.emit({kind: 'file', value: $event})" (openPage)="source.emit({kind: 'file', value: $event})"
    (openLink)="source.emit({kind: 'link', value: $event})" />`,
  styles: ':host { display: block; min-width: 0; font-weight: var(--text-body-weight); }',
})
export class InboxProseComponent {
  readonly text = input.required<string>();
  readonly source = output<InboxSource>();
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly actions = inject(InboxActions);
  private readonly destroy = inject(DestroyRef);
  protected readonly copied = signal<string | null>(null);
  private timer?: ReturnType<typeof setTimeout>;
  constructor() { this.destroy.onDestroy(() => clearTimeout(this.timer)); }
  protected async copy(text: string): Promise<void> {
    try {
      await this.bridge.writeClipboardText(text);
      if (this.destroy.destroyed) return;
      clearTimeout(this.timer);
      this.copied.set(text);
      this.timer = setTimeout(() => this.copied.set(null), 2000);
    } catch {
      if (!this.destroy.destroyed) this.actions.error.set('The code could not be copied.');
    }
  }
}
