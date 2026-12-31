import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { IconComponent } from '../../../ui';
import { fitsImageBudget } from './raster-size';

@Component({
  selector: 'ex-phone-artefact-image',
  imports: [IconComponent],
  templateUrl: './artefact-image.component.html',
  styleUrl: './artefact-image.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArtefactImageComponent {
  readonly url = input.required<string>();
  readonly name = input.required<string>();
  protected readonly fits = computed(() => fitsImageBudget(this.url()));
  protected readonly size = signal('');
  protected readonly failed = signal(false);
  protected readonly zoom = signal(1);
  protected readonly attempt = signal(0);

  protected loaded(image: HTMLImageElement): void {
    this.size.set(image.naturalWidth + ' × ' + image.naturalHeight);
  }

  protected retry(): void {
    this.failed.set(false);
    this.attempt.update(value => value + 1);
  }
}
