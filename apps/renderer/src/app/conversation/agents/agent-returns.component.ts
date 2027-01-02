import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, output, signal, viewChildren } from '@angular/core';
import { ButtonComponent, FoldComponent, IconComponent } from '../../ui';
import { AttachmentsComponent } from '../chat/attachments.component';
import { MentionComponent } from '../composer/mention.component';
import { MarkdownComponent } from '../markdown/markdown.component';
import type { MarkdownAssetResolver } from '../markdown/markdown-parser';
import { AgentReturnLineComponent } from './agent-return-line.component';
import { returnLine, type AgentReturn } from './agent-returns.models';
import { agentControl, type AgentWorkIntent } from './agent-work.models';

/** A report this long gets a way to close it where it ends. */
const LONG = 1200;

/**
 * Agents that came back to a conversation: an event, never a message of the
 * person. One line for all that came back while nobody said anything.
 */
@Component({
  selector: 'ex-agent-returns',
  imports: [AgentReturnLineComponent, AttachmentsComponent, ButtonComponent, FoldComponent, IconComponent, MarkdownComponent, MentionComponent],
  templateUrl: './agent-returns.component.html',
  styleUrl: './agent-returns.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.arriving]': 'arriving()', '[class.inline]': 'inline()' },
})
export class AgentReturnsComponent {
  readonly returns = input.required<readonly AgentReturn[]>();
  /** Inside the work of a turn, which has no column for the logos. */
  readonly inline = input(false);
  readonly isNew = input(false);
  readonly controlsDisabled = input(false);
  readonly resolve = input<MarkdownAssetResolver>();
  readonly copiedCode = input<string | null>(null);
  readonly requested = output<AgentWorkIntent>();
  readonly layoutChanging = output<HTMLElement>();
  readonly copyCode = output<string>();
  readonly openLink = output<string>();
  readonly openFile = output<string>();
  readonly openPage = output<string>();
  /** Read once, so that later returns on the same line do not play it again. */
  protected readonly arriving = linkedSignal<boolean, boolean>({ source: this.isNew, computation: (now, before) => before?.value ?? now });
  protected readonly line = computed(() => returnLine(this.returns()));
  protected readonly rows = computed(() => this.returns().map(item => ({ item, line: returnLine([item]), long: item.text.length > LONG })));
  protected readonly single = computed(() => this.returns().length === 1);
  protected readonly session = computed(() => {
    const target = this.returns()[0]!.target;
    return this.single() && target.kind === 'session' ? target.session.sessionId : undefined;
  });
  protected readonly open = signal(false);
  /** Reports that are open, and those that were. A closing one keeps its text until it is closed. */
  protected readonly shown = signal<ReadonlySet<string>>(new Set());
  protected readonly read = signal<ReadonlySet<string>>(new Set());
  protected readonly bodyId = 'agent-returns-' + crypto.randomUUID();
  /** The line of all, then those of the single reports. */
  private readonly lines = viewChildren(AgentReturnLineComponent);

  protected sessionOf(item: AgentReturn): number | undefined {
    return item.target.kind === 'session' ? item.target.session.sessionId : undefined;
  }

  protected toggle(control: HTMLElement): void {
    this.layoutChanging.emit(control);
    if (this.single() && !this.open()) this.show(this.returns()[0]!.id, true);
    this.open.update(open => !open);
  }

  protected toggleReport(item: AgentReturn, control: HTMLElement): void {
    this.layoutChanging.emit(control);
    this.show(item.id, !this.shown().has(item.id));
  }

  /** From the end of a long report back to its line. */
  protected close(item: AgentReturn, index: number): void {
    const control = this.lines()[this.single() ? 0 : index + 1]!.control().nativeElement;
    control.focus();
    if (this.single()) this.toggle(control);
    else this.toggleReport(item, control);
  }

  protected visit(item: AgentReturn, event: Event): void {
    this.requested.emit({ target: item.target, action: item.outcome === 'decision' ? 'answer' : 'open', origin: agentControl(event) });
  }

  private show(id: string, open: boolean): void {
    this.shown.update(ids => { const next = new Set(ids); if (open) next.add(id); else next.delete(id); return next; });
    if (open) this.read.update(ids => new Set(ids).add(id));
  }
}
