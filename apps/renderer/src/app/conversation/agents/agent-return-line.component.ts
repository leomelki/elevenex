import { ChangeDetectionStrategy, Component, ElementRef, input, output, viewChild } from '@angular/core';
import { IconComponent, StatusGlyphComponent } from '../../ui';
import { AgentMarkComponent } from '../composer/agent-mark.component';
import type { ReturnLine } from './agent-returns.models';

/** Who came back and how, on one line that opens what stands below it. */
@Component({
  selector: 'ex-agent-return-line',
  imports: [AgentMarkComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './agent-return-line.component.html',
  styleUrl: './agent-return-line.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.open]': 'open()' },
})
export class AgentReturnLineComponent {
  readonly line = input.required<ReturnLine>();
  readonly open = input(false);
  /** ID of what it opens. */
  readonly controls = input.required<string>();
  /** The one conversation behind it. */
  readonly session = input<number>();
  /** With the control, which stays in its place. */
  readonly toggled = output<HTMLElement>();
  readonly control = viewChild.required<ElementRef<HTMLButtonElement>>('control');
}
