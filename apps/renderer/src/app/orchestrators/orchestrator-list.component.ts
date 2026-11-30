import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ButtonComponent, IconButtonComponent, IconComponent, StatusGlyphComponent, STATUS_LABELS, type Status } from '../ui';
import { OrchestratorStore } from './orchestrator.store';

@Component({
  selector: 'ex-orchestrator-list',
  imports: [ButtonComponent, IconButtonComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './orchestrator-list.component.html', styleUrl: './orchestrator-list.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OrchestratorListComponent {
  protected readonly store = inject(OrchestratorStore);
  protected readonly labels = STATUS_LABELS;
  protected status(value: string): Status {
    return value === 'attention' || value === 'running' || value === 'failed' || value === 'review' || value === 'done' ? value : 'queued';
  }
}
