import { ChangeDetectionStrategy, Component, input, linkedSignal, output } from '@angular/core';
import { FoldComponent, IconComponent } from '../../src/app/ui';
import { MarkdownComponent } from '../../src/app/conversation/markdown/markdown.component';
import type { Brief, BriefEvidence, EvidenceKind } from './lead.models';

const EVIDENCE_ICONS: Readonly<Record<EvidenceKind, string>> = {
  file: 'file', session: 'chat', metric: 'target', pr: 'pr', link: 'link',
};

/**
 * The artifact behind a decision: what is going on and why it is yours, the
 * evidence as chips you can open, and an optional excerpt (a few diff or log
 * lines) on demand. Readable in under a minute; what each option changes lives
 * on the options themselves.
 */
@Component({
  selector: 'ex-brief',
  imports: [FoldComponent, IconComponent, MarkdownComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './brief.component.html',
  styleUrl: './brief.component.css',
})
export class BriefComponent {
  readonly brief = input.required<Brief>();
  /** Initial excerpt disclosure; the reader owns it afterwards. */
  readonly open = input(false);
  readonly openEvidence = output<BriefEvidence>();
  protected readonly expanded = linkedSignal(() => this.open());
  protected icon(kind: EvidenceKind): string { return EVIDENCE_ICONS[kind]; }
  protected tone(line: string): string { return line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'context'; }
}
