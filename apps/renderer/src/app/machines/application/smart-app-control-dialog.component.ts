import { ChangeDetectionStrategy, Component, DestroyRef, inject, input, output, signal } from '@angular/core';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { ButtonComponent, IconComponent } from '../../ui';

@Component({
  selector: 'ex-smart-app-control-dialog',
  imports: [ButtonComponent, IconComponent],
  templateUrl: './smart-app-control-dialog.component.html',
  styleUrl: './smart-app-control-dialog.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'smart-app-title', 'aria-describedby': 'smart-app-reason' },
})
export class SmartAppControlDialogComponent {
  readonly address = input.required<string>();
  readonly active = input.required<boolean>();
  readonly closed = output<void>();
  readonly retry = output<void>();
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly destroy = inject(DestroyRef);
  protected readonly copyState = signal<'idle' | 'copying' | 'copied' | 'failed'>('idle');

  // Never interpolate SSH data into shell text. Guard against pasting locally
  // and ask the administrator to confirm the actual destination in PowerShell.
  protected readonly command = String.raw`if (!$env:SSH_CONNECTION) {
  throw 'Connect over SSH first'
} elseif ((Read-Host "Turn off Smart App Control on $($env:COMPUTERNAME)? Type YES") -ceq 'YES') {
  $key = 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy'
  Set-ItemProperty $key VerifiedAndReputablePolicyState 0 -ErrorAction Stop
  CiTool.exe -r
}`;

  protected async copy(): Promise<void> {
    if (!this.active() || this.copyState() === 'copying') return;
    this.copyState.set('copying');
    try {
      await this.bridge.writeClipboardText(this.command);
      if (!this.destroy.destroyed && this.active()) this.copyState.set('copied');
    } catch {
      if (!this.destroy.destroyed && this.active()) this.copyState.set('failed');
    }
  }
}
