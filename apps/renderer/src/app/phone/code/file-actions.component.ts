import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { IconComponent } from '../../ui';
import { childPath, parentPath, sensitive, type Folder, type TextFile } from './code-read';
import type { FileAction } from './file-operations';

export interface FileIntent { readonly action: FileAction; readonly destination: string }

@Component({
  selector: 'ex-phone-file-actions',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { '(keydown)': 'escape($event)' },
  templateUrl: './file-actions.component.html',
  styleUrl: './code.component.css',
})
export class FileActionsComponent {
  readonly subject = input.required<Folder | TextFile>();
  readonly blocked = input(false);
  readonly dirty = input(false);
  readonly busy = input(false);
  readonly error = input('');
  readonly submitIntent = output<FileIntent>();
  readonly closed = output<void>();
  readonly discard = output<void>();
  readonly reload = output<void>();
  readonly reference = output<HTMLButtonElement>();
  readonly canReference = input(false);
  readonly preview = output<void>();
  readonly editing = input(false);
  readonly copy = input(false);
  protected readonly choice = linkedSignal<FileAction | 'discard' | null>(() => this.copy() ? 'copy' : null);
  protected readonly labels = { create: 'Create file', mkdir: 'Create folder', rename: 'Rename', delete: 'Delete', copy: 'Save a copy', discard: 'Discard draft' };
  protected readonly name = signal('');
  protected readonly field = viewChild<ElementRef<HTMLInputElement>>('nameField');
  protected readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  protected readonly folder = computed(() => {
    const subject = this.subject();
    return this.choice() === 'create' || this.choice() === 'mkdir' ? subject.path : parentPath(subject.path);
  });
  protected readonly target = computed(() => childPath(this.folder(), this.name()));
  protected readonly sensitive = sensitive;

  constructor() {
    afterRenderEffect(() => {
      this.choice();
      const input = this.field()?.nativeElement;
      if (input) { input.focus(); input.select(); }
      else this.heading()?.nativeElement.focus();
    });
  }

  protected choose(choice: FileAction | 'discard' | null): void {
    this.name.set(choice === 'rename' ? this.subject().path.split('/').at(-1)! : '');
    this.choice.set(choice);
  }

  protected escape(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.isComposing || this.busy()) return;
    event.preventDefault();
    if (this.choice()) this.choose(null);
    else this.closed.emit();
  }

  protected commit(): void {
    const action = this.choice(), target = this.target();
    if (!action || this.busy()) return;
    if (action === 'discard') { this.discard.emit(); return; }
    if (action === 'delete' || target && target !== this.subject().path) {
      this.submitIntent.emit({ action, destination: target ?? '' });
    }
  }
}
