import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import type { CodeRoute } from '../navigation/phone-route';
import { ChangesComponent } from './changes.component';
import { FilesComponent } from './files.component';
import { GitComponent } from './git.component';

@Component({
  selector: 'ex-phone-code',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ChangesComponent, FilesComponent, GitComponent],
  templateUrl: './code.component.html',
  styles: ':host > * { display: block; height: 100%; }',
})
export class CodeComponent {
  readonly route = input.required<CodeRoute>();
}
