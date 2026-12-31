import { ChangeDetectionStrategy, Component, type ElementRef, afterRenderEffect, computed, inject, input, resource, signal, viewChild } from '@angular/core';
import { IconComponent } from '../../ui';
import type { CodeRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { ToolPageComponent } from '../tools/tool-page.component';
import { readCode, type ReviewWindow } from './code-read';

@Component({
  selector: 'ex-phone-code',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ToolPageComponent, IconComponent],
  templateUrl: './code.component.html',
  styleUrl: './code.component.css',
})
export class CodeComponent {
  readonly route = input.required<CodeRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly names = { changes: 'Changes', files: 'Files', git: 'Git' };
  protected readonly after = signal<string | undefined>(undefined);
  protected readonly review = signal<ReviewWindow>({ offset: 0 });
  protected readonly data = resource({
    params: () => {
      const scopeId = this.hub.scope(), route = this.route(), after = this.after(), review = this.review();
      return scopeId && this.hub.task()?.id === route.taskId ? { scopeId, route, after, review } : undefined;
    },
    loader: ({ params, abortSignal }) => readCode(this.hub, { scopeId: params.scopeId, taskId: params.route.taskId },
      params.route, abortSignal, params.after, params.review),
  });
  private readonly marker = viewChild<ElementRef<HTMLElement>>('mark');
  protected readonly location = computed(() => {
    const reply = this.data.value(), route = this.route();
    if (!reply?.ok || reply.value.kind !== 'file' || route.screen !== 'files' || !route.line) return null;
    // Keep a large source file in three text nodes instead of a DOM row per line.
    const text = reply.value.content;
    let start = 0;
    for (let at = 1; at < route.line; at++) {
      const newline = text.indexOf('\n', start);
      if (newline < 0) return null;
      start = newline + 1;
    }
    const newline = text.indexOf('\n', start), end = newline < 0 ? text.length : newline;
    if (route.column && start + route.column - 1 > end) return null;
    const offset = start + (route.column ?? 1) - 1;
    return { before: text.slice(0, offset), target: text.slice(offset, end), after: text.slice(end) };
  });

  constructor() {
    afterRenderEffect(() => {
      const mark = this.marker()?.nativeElement;
      if (mark && this.hub.nav.route() === this.route() && !this.hub.nav.position(this.hub.nav.key())) {
        mark.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
    });
  }
}
