import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { PresetPickerComponent, type AgentConfig } from '../conversation';
import { ButtonComponent, DropdownComponent, IconComponent, type DropdownOption } from '../ui';

/** What a conversation opens on before its first message: one question and the agents to answer it.
 * Shared by new sessions and the start chat; the owner supplies the composer below it. */
@Component({
  selector: 'ex-session-welcome',
  imports: [PresetPickerComponent, ButtonComponent, DropdownComponent, IconComponent],
  templateUrl: './session-welcome.component.html',
  styleUrl: './session-welcome.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.preset-editing]': 'editing()' },
})
export class SessionWelcomeComponent {
  readonly heading = input('What should we work on?');
  /** Said instead of the presets while there is nothing to choose. */
  readonly status = input('');
  /** The choices are on their way. Their place is kept, so that nothing moves when they come. */
  readonly pending = input(false);
  /** How many cards were here last time. */
  readonly expected = input(3);
  protected readonly blanks = computed<readonly AgentConfig[]>(() => Array.from({ length: Math.min(24, this.expected()) }, (_, index) =>
    ({ id: 'blank-' + index, preset: '\u00a0', harness: '', harnessLabel: '\u00a0', mark: '', model: '', modelLabel: '\u00a0' })));
  readonly presets = input<readonly AgentConfig[]>([]);
  readonly value = input('');
  readonly editedPreset = input<AgentConfig>();
  readonly disabled = input(false);
  /** Presets are saved in a conversation. Before there is one they can only be chosen. */
  readonly manageable = input(true);
  readonly editing = input(false);
  readonly defaultPreset = input('');
  readonly defaultOptions = input<readonly DropdownOption[]>([]);
  readonly note = input('');
  readonly selected = output<string>();
  readonly defaultChanged = output<string>();
  readonly editingChanged = output<boolean>();
  readonly presetRequested = output<void>();
  readonly editRequested = output<string>();
  readonly removed = output<string>();
  readonly moved = output<{ id: string; target: string; restoreFocus: boolean }>();
  protected readonly full = computed(() => this.presets().length >= 24);
  protected readonly actions = computed<readonly ('edit' | 'new')[]>(() =>
    !this.presets().length && !this.editing() ? ['new'] : this.editing() ? ['new', 'edit'] : ['edit', 'new']);
}
