import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { ButtonComponent, IconComponent } from '../../ui';
import { PhoneConnection } from './phone-connection';

@Component({
  selector: 'ex-phone-pairing',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './pairing.component.html',
  styleUrl: './pairing.component.css',
})
export class PairingComponent {
  protected readonly connection = inject(PhoneConnection);
  protected readonly name = signal('My phone');
  protected readonly complete = signal(false);

  protected edited(input: HTMLInputElement): void {
    input.value = input.value.replace(/[^0-9]/g, '').slice(0, 8);
    this.complete.set(input.value.length === 8);
  }

  protected submit(event: Event, input: HTMLInputElement): void {
    event.preventDefault();
    if (!this.complete() || !this.name().trim()) return;
    const digits = input.value;
    input.value = '';
    this.complete.set(false);
    void this.connection.pair(digits, this.name());
  }
}
