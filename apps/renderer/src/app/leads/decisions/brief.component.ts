import { ChangeDetectionStrategy, Component, input, linkedSignal, output } from '@angular/core';
import { FoldComponent, IconComponent } from '../../ui';
import { MarkdownComponent } from '../../conversation/markdown/markdown.component';
import type { Brief, BriefEvidence, EvidenceKind } from './decision.models';

const EVIDENCE_ICONS: Readonly<Record<EvidenceKind, string>> = {
  file: 'file', session: 'chat', metric: 'target', pr: 'pr', link: 'link', artefact: 'layers',
};

const EVIDENCE_NAMES: Readonly<Record<EvidenceKind, string>> = {
  file: 'File', session: 'Session', metric: 'Metric', pr: 'Pull request', link: 'Link', artefact: 'Artefact',
};

/**
 * The record behind a decision: what is going on and why it is yours, the
 * evidence as chips you can open, and an optional excerpt (a few diff or log
 * lines) on demand. What each option changes lives on the options themselves.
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
  readonly excerptOpen = input(false);
  /** Distinct per mounted instance when the same brief shows twice. */
  readonly idPrefix = input('brief');
  readonly openEvidence = output<BriefEvidence>();
  readonly openFile = output<string>();
  readonly openLink = output<string>();
  protected readonly expanded = linkedSignal(() => this.excerptOpen());
  protected icon(kind: EvidenceKind): string { return EVIDENCE_ICONS[kind]; }
  protected evidenceName(evidence: BriefEvidence): string {
    return [EVIDENCE_NAMES[evidence.kind], evidence.label, evidence.detail].filter(Boolean).join(': ');
  }
  protected tone(line: string): 'add' | 'del' | 'context' {
    return line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'context';
  }
}
