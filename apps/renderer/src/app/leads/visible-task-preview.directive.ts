import { DestroyRef, Directive, ElementRef, afterNextRender, computed, effect, inject, input, linkedSignal, signal, untracked } from '@angular/core';
import type { TaskPeek, TaskPeekProvider } from '../tasks';
import type { LeadEntryView } from './lead.models';

/** The visible portion of a lead's plan shares its small preview reads with the hover popover. */
@Directive({ selector: '[exVisibleTaskPreview]', exportAs: 'exVisibleTaskPreview' })
export class VisibleTaskPreviewDirective {
  readonly exVisibleTaskPreview = input<TaskPeekProvider | null>(null);
  readonly previewEntry = input.required<LeadEntryView>();
  readonly pageVersion = input('');
  private readonly visible = signal(false);
  private readonly taskId = computed(() => this.previewEntry().taskId);
  private readonly report = computed(() => JSON.stringify([this.previewEntry().stage, this.previewEntry().line]));
  readonly snapshot = linkedSignal<readonly [string | null | undefined, TaskPeekProvider | null], TaskPeek | null>({
    source: () => [this.taskId(), this.exVisibleTaskPreview()], computation: () => null,
  });
  readonly diff = computed(() => {
    const changes = this.snapshot()?.changes;
    return changes && !changes.guarded && changes.total > 0 ? changes : this.previewEntry().diff;
  });

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const destroy = inject(DestroyRef);
    afterNextRender(() => {
      if (typeof IntersectionObserver === 'undefined') return;
      const observer = new IntersectionObserver(entries => this.visible.set(!!entries[0]?.isIntersecting));
      observer.observe(host);
      destroy.onDestroy(() => observer.disconnect());
    });
    effect(onCleanup => {
      const id = this.taskId(), read = this.exVisibleTaskPreview();
      if (!id || !read || !this.visible() || host.closest('[hidden], [inert]')) return;
      this.pageVersion();
      this.report();
      const controller = new AbortController();
      onCleanup(() => controller.abort());
      void untracked(() => read(id, controller.signal)).catch(() => ({})).then(result => {
        if (!controller.signal.aborted) this.snapshot.set(result);
      });
    });
  }
}
