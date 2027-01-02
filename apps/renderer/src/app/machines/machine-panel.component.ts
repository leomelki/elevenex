import { afterRenderEffect, ChangeDetectionStrategy, Component, computed, ElementRef, input, linkedSignal, OnChanges, output, viewChild, viewChildren } from '@angular/core';
import { IconComponent, KbdComponent, KeysPipe, TooltipDirective } from '../ui';
import { Machine, MachineDestination, MachineDestinationRequest, MachineGuest, machineIcon, NO_WINDOWS_SIGN_IN, lacksWindowsSignIn } from './machine.models';

@Component({
  selector: 'ex-machine-panel',
  imports: [IconComponent, KbdComponent, KeysPipe, TooltipDirective],
  templateUrl: './machine-panel.component.html',
  styleUrls: ['./island-controls.css', './machine-panel.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MachinePanelComponent implements OnChanges {
  readonly destinations = input<readonly MachineDestination[]>([]);
  readonly destinationRequested = output<MachineDestinationRequest>();
  readonly machine = input.required<Machine>();
  readonly guests = input<readonly MachineGuest[]>([]);
  readonly disabled = input(false);
  readonly highlight = input<'change' | 'new'>();
  readonly changeRequested = output<void>();
  readonly disconnectRequested = output<void>();
  readonly accountLabel = input<string>();
  readonly accountRequested = output<void>();
  readonly enrollmentRequested = output<Machine>();
  readonly guestDisconnected = output<MachineGuest>();
  readonly newWindow = output<void>();
  /** Offered only while a connected Windows engine runs outside the desktop session. */
  readonly desktopSessionRequested = output<void>();
  protected readonly icon = machineIcon;
  protected readonly noSignInText = NO_WINDOWS_SIGN_IN;
  protected readonly lacksWindowsSignIn = lacksWindowsSignIn;
  private readonly panel = viewChild<ElementRef<HTMLElement>>('panel');
  protected readonly searchable = computed(() => this.destinations().length > 5);
  protected readonly query = linkedSignal({ source: this.searchable, computation: () => '' });
  protected readonly matches = computed(() => {
    const query = this.query().trim().toLocaleLowerCase();
    const rows = query ? this.destinations().filter(item => item.name.toLocaleLowerCase().includes(query)) : this.destinations();
    return rows.map(item => {
      // Preserve numbered hostnames and the short comparison suffix on twins.
      const suffix = item.name.match(/(?: · [A-F0-9]{4}|[-_ ]?\d{1,8})$/u)?.[0] ?? '';
      return { ...item, prefix: item.name.slice(0, item.name.length - suffix.length), suffix };
    });
  });
  private readonly change = viewChild<ElementRef<HTMLButtonElement>>('change');
  private readonly choices = viewChildren<ElementRef<HTMLButtonElement>>('choice');
  private wasDisabled = false;

  ngOnChanges(): void {
    // A revocation or sleep can remove or disable the focused button before
    // the island's focus trap sees another key. Keep focus inside the menu.
    const active = this.panel()?.nativeElement.ownerDocument.activeElement;
    if (this.disabled() || !active || !this.panel()?.nativeElement.contains(active)) return;
    const row = active.closest<HTMLElement>('[data-destination]');
    const lostRow = row && !this.matches().some(item => item.id === row.dataset['destination'] && item.available);
    if (lostRow || (!this.searchable() && active.matches('.filter input'))) this.change()?.nativeElement.focus();
  }

  protected open(item: MachineDestination, newWindow: boolean): void {
    if (!this.disabled() && item.available) this.destinationRequested.emit({ id: item.id, newWindow });
  }

  protected searchKey(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Escape' && this.query()) {
      event.preventDefault();
      event.stopPropagation();
      this.query.set('');
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      this.navigate(event);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const query = this.query().trim().toLocaleLowerCase();
      const first = this.matches().find(item => item.name.toLocaleLowerCase() === query) ??
        this.matches().find(item => item.available);
      if (first) this.open(first, event.ctrlKey || event.metaKey);
    }
  }

  protected navigate(event: KeyboardEvent): void {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const choices = this.choices().map(ref => ref.nativeElement).filter(button => !button.disabled);
    if (!choices.length) return;
    const index = choices.findIndex(button => button === event.target);
    const last = choices.length - 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
      : event.key === 'ArrowDown' ? (index + 1) % choices.length : index <= 0 ? last : index - 1;
    event.preventDefault();
    choices[next]?.focus();
  }

  constructor() {
    afterRenderEffect(() => {
      const disabled = this.disabled();
      const panel = this.panel()?.nativeElement;
      // Disabling a focused native button moves focus to the document body.
      // Keep a keyboard destination inside the island while all actions wait.
      if (disabled && !this.wasDisabled && panel &&
        (document.activeElement === document.body || panel.contains(document.activeElement))) {
        panel.focus({ preventScroll: true });
      }
      this.wasDisabled = disabled;
    });
  }
}
