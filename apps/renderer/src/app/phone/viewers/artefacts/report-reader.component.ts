import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, inject, input, output, signal } from '@angular/core';
import { IconComponent } from '../../../ui';
import type { Reading, ReportLink, ReportNode } from './html-reading';

export interface ReportPosition {
  readonly revision: number;
  readonly steps: Map<number, number>;
  readonly disclosures: Map<number, boolean>;
}

function contains(node: ReportNode, target?: ReportNode): boolean {
  return !!target && (node === target || node.children.some(child => contains(child, target)));
}

function firstText(node?: ReportNode): ReportNode | undefined {
  if (!node || node.kind === 'text') return node;
  for (const child of node.children) {
    const text = firstText(child);
    if (text?.text?.trim()) return text;
  }
  return undefined;
}

@Component({
  selector: 'ex-phone-report-reader',
  imports: [NgTemplateOutlet, IconComponent],
  templateUrl: './report-reader.component.html',
  styleUrl: './report-reader.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReportReaderComponent {
  readonly report = input.required<Reading>();
  readonly active = input<ReportNode>();
  readonly position = input.required<ReportPosition>();
  readonly followed = output<ReportLink>();
  readonly selected = output<string | null>();
  protected readonly marked = computed(() => firstText(this.active()));
  protected readonly moved = signal<number | null>(null);
  protected readonly failed = signal(new Set<number>());

  constructor() {
    const root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    // Native toggle events are queued. A link can remove this view before the event is delivered.
    inject(DestroyRef).onDestroy(() => {
      root.querySelectorAll<HTMLDetailsElement>('details[data-offset]').forEach(element => {
        this.position().disclosures.set(Number(element.dataset['offset']), element.open);
      });
    });
  }

  protected unavailable(node: ReportNode): void {
    this.failed.update(previous => new Set(previous).add(node.source));
  }

  protected expanded(node: ReportNode): boolean {
    return contains(node, this.active()) || (this.position().disclosures.get(node.source) ?? !!node.open);
  }

  protected index(sequence: ReportNode): number {
    const target = sequence.children.findIndex(step => contains(step, this.active()));
    if (target >= 0) return target;
    const saved = this.position().steps.get(sequence.source) ?? 0;
    return sequence.children[saved] ? saved : 0;
  }

  protected turn(sequence: ReportNode, delta: number): void {
    const current = this.index(sequence), index = current + delta;
    const step = sequence.children[index];
    if (!step) return;
    this.position().steps.set(sequence.source, index);
    this.moved.set(sequence.source);
    // A caption or image can be the target of an incoming part, even on a later step.
    if (step.id || contains(sequence.children[current]!, this.active())) this.selected.emit(step.id ?? null);
  }
}
