import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { ProjectMarkComponent, type ProjectMark } from '../../tasks';

@Component({
  selector: 'ex-phone-mark',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ProjectMarkComponent],
  template: `
    <ex-project-mark [size]="size()" [decorative]="true" [name]="face().name" [logo]="face().logo"
      [initials]="face().initials" [hue]="face().hue ?? 'steel'" [emoji]="face().emoji" [icon]="face().icon" />
  `,
  styles: ':host { display: inline-flex; flex: none; }',
})
export class PhoneMarkComponent {
  readonly face = input.required<ProjectMark>();
  readonly size = input(32);
}
