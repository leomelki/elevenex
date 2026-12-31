import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, model, signal } from '@angular/core';
import type { WorkspaceAppearance } from '@elevenex/shared';
import { PROJECT_EMOJI, PROJECT_HUES, PROJECT_ICONS, projectFace } from '../../projects';
import { PROJECT_IMAGE_ACCEPT, readProjectImage } from '../../projects/project-image';
import { FoldComponent, IconComponent } from '../../ui';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';

@Component({
  selector: 'ex-phone-project-look',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhoneMarkComponent, FoldComponent, IconComponent],
  templateUrl: './project-look.component.html',
  styleUrl: './project-look.component.css',
})
export class ProjectLookComponent {
  readonly name = input.required<string>();
  readonly appearance = model.required<WorkspaceAppearance>();
  readonly disabled = input(false);
  readonly pending = signal(false);
  protected readonly hues = PROJECT_HUES;
  protected readonly icons = PROJECT_ICONS;
  protected readonly emoji = PROJECT_EMOJI;
  protected readonly accept = PROJECT_IMAGE_ACCEPT;
  protected readonly error = signal('');
  protected readonly expanded = signal(false);
  protected readonly face = computed(() => projectFace({ name: this.name().trim(), ...this.appearance() }));
  protected readonly blocked = computed(() => this.disabled() || this.pending());
  private read?: AbortController;

  constructor() { inject(DestroyRef).onDestroy(() => this.read?.abort()); }

  protected patch(change: WorkspaceAppearance): void {
    if (this.blocked()) return;
    this.appearance.update(value => ({ ...value, ...change }));
  }

  protected async choose(field: HTMLInputElement): Promise<void> {
    const file = field.files?.[0];
    field.value = '';
    if (!file || this.blocked()) return;
    const controller = new AbortController();
    this.read = controller;
    this.pending.set(true);
    this.error.set('');
    try {
      const image = await readProjectImage(file, controller.signal);
      if (!controller.signal.aborted && !this.disabled()) this.appearance.update(value => ({ ...value, image }));
    } catch (issue) {
      if (!controller.signal.aborted) this.error.set(issue instanceof Error ? issue.message : 'Try a different image.');
    } finally { this.pending.set(false); }
  }
}
