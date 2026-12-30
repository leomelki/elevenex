import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, inject, input, output } from '@angular/core';
import { ButtonComponent, FoldComponent } from '../../ui';
import { ListPresence } from '../../ui/motion/list-presence';
import type { TaskSession, TaskSessionArchive } from '../task.models';
import { SessionRowComponent } from './session-row.component';

/** Bounded history rows; the owner controls disclosure, loading and restore. */
@Component({
  selector: 'ex-archived-sessions',
  imports: [ButtonComponent, FoldComponent, SessionRowComponent],
  templateUrl: './archived-sessions.component.html',
  styleUrl: './archived-sessions.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArchivedSessionsComponent {
  readonly archive = input.required<TaskSessionArchive>();
  readonly open = input(false);
  readonly selected = input<string | null>(null);
  readonly disabled = input(false);
  /** The latest ones, or those before the ones that are shown. */
  readonly requested = output<void>();
  readonly selectSession = output<string>();
  readonly restoreRequested = output<TaskSession>();
  protected readonly presence = new ListPresence(
    () => this.archive().sessions,
    session => session.id,
    inject<ElementRef<HTMLElement>>(ElementRef).nativeElement,
    inject(DestroyRef),
  );
}
