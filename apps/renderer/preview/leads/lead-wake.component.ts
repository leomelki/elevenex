import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent } from '../../src/app/ui';
import { AgentMarkComponent } from '../../src/app/conversation/composer/agent-mark.component';
import { MarkdownComponent } from '../../src/app/conversation/markdown/markdown.component';
import type { WakeEvent, WakeKind } from './lead.models';

const VERBS: Readonly<Record<WakeKind, string>> = {
  reported: 'Reported', asked: 'Asked', failed: 'Failed', quiet: 'Went quiet', you: 'You wrote',
  handed: 'Given to the lead', took: 'You took it over',
};

/**
 * What woke the lead, at the top of a turn you didn't start: one row per
 * update, newest last, in a quiet well (it's neither your bubble nor the
 * lead's reply). Each row opens in place onto the full report.
 */
@Component({
  selector: 'ex-lead-wake',
  imports: [ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, AgentMarkComponent, MarkdownComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-wake.component.html',
  styleUrl: './lead-wake.component.css',
  host: { '[class.is-new]': 'isNew()' },
})
export class LeadWakeComponent {
  readonly events = input.required<readonly WakeEvent[]>();
  /** Arrived while you watch: grows in. History never animates. */
  readonly isNew = input(false);
  readonly openSession = output<WakeEvent>();
  protected readonly opened = signal<string | null>(null);
  protected verb(kind: WakeKind): string { return VERBS[kind]; }
  protected toggle(id: string): void { this.opened.update(current => current === id ? null : id); }
}
