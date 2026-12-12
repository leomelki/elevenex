import { CdkTrapFocus } from '@angular/cdk/a11y';
import { CdkConnectedOverlay, CdkOverlayOrigin, type ConnectedPosition } from '@angular/cdk/overlay';
import {
  afterNextRender, ChangeDetectionStrategy, Component, computed, ElementRef,
  inject, Injector, input, linkedSignal, output, signal, viewChild,
} from '@angular/core';
import { ButtonComponent, IconButtonComponent, IconComponent } from '../ui';
import type { PresetChanges } from './session-chat-presets';

@Component({
  selector: 'ex-session-preset-changes',
  imports: [ButtonComponent, IconButtonComponent, IconComponent, CdkConnectedOverlay, CdkOverlayOrigin, CdkTrapFocus],
  templateUrl: './session-preset-changes.component.html',
  styleUrl: './session-preset-changes.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionPresetChangesComponent {
  readonly changes = input.required<PresetChanges | null>();
  readonly blocked = input(false);
  readonly busy = input(false);
  readonly names = input<readonly string[]>([]);
  readonly reverted = output<string>();
  readonly updated = output<void>();
  readonly savedAsNew = output<string>();

  private readonly injector = inject(Injector);
  private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');
  private readonly panel = viewChild<ElementRef<HTMLElement>>('panel');
  private readonly nameInput = viewChild<ElementRef<HTMLInputElement>>('nameInput');
  private readonly saveAsNew = viewChild<unknown, ElementRef<HTMLButtonElement>>('saveAsNew', { read: ElementRef });
  private readonly presetId = computed(() => this.changes()?.saved.id);
  protected readonly open = linkedSignal({ source: this.presetId, computation: () => false });
  protected readonly naming = linkedSignal({ source: this.open, computation: () => false });
  protected readonly name = signal('');
  protected readonly normalizedName = computed(() => this.name().trim());
  protected readonly duplicateName = computed(() => {
    const name = this.normalizedName().toLowerCase();
    return !!name && this.names().some(saved => saved.toLowerCase() === name);
  });
  protected readonly positions: ConnectedPosition[] = [
    { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -8 },
    { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 8 },
  ];

  protected toggle(): void {
    if (this.open()) {
      this.close();
      return;
    }
    this.open.set(true);
    afterNextRender(() => this.panel()?.nativeElement.focus({ preventScroll: true }), { injector: this.injector });
  }

  protected close(restoreFocus = true): void {
    this.open.set(false);
    if (restoreFocus) this.trigger().nativeElement.focus({ preventScroll: true });
  }

  protected outside(event: MouseEvent): void {
    if (event.target instanceof Node && this.trigger().nativeElement.contains(event.target)) return;
    this.close(false);
  }

  protected escape(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.naming() && !this.busy()) this.cancelNaming();
    else this.close();
  }

  protected startNaming(): void {
    this.name.set('');
    this.naming.set(true);
    afterNextRender(() => this.nameInput()?.nativeElement.focus({ preventScroll: true }), { injector: this.injector });
  }

  protected cancelNaming(): void {
    this.naming.set(false);
    afterNextRender(() => this.saveAsNew()?.nativeElement.focus({ preventScroll: true }), { injector: this.injector });
  }

  protected submit(event: Event): void {
    event.preventDefault();
    if (!this.blocked() && this.normalizedName() && !this.duplicateName() && this.names().length < 24)
      this.savedAsNew.emit(this.normalizedName());
  }
}
