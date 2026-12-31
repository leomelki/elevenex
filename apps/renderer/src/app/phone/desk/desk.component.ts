import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { PHASE_LABELS, unread } from '../../leads/goal-view';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { DeskRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { ThreadDirectory } from '../threads/thread-directory';
import { ThreadRowComponent } from '../threads/thread-row.component';

@Component({
  selector: 'ex-phone-desk',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, PhoneMarkComponent, ThreadRowComponent, ButtonComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './desk.component.html',
  styleUrl: './desk.component.css',
})
export class DeskComponent {
  readonly route = input.required<DeskRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly nav = this.hub.nav;
  protected readonly leads = this.hub.leads;
  protected readonly threads = inject(ThreadDirectory);
  protected readonly labels = PHASE_LABELS;
  protected readonly limit = signal(5);
  protected readonly goal = computed(() => {
    const route = this.route(), goal = this.leads.goal();
    return route.screen === 'lead' && goal?.task === route.taskId && goal.session === route.sessionId &&
      goal.question?.id === route.question ? goal : null;
  });
  protected readonly replies = computed(() => this.leads.replies().filter(({ talk }) => unread(talk)));
  protected readonly ready = computed(() => this.leads.cards().filter(card => this.leads.summary(card).phase === 'ready'));
  protected readonly sectionRows = computed(() => {
    const pinned = new Set([
      ...this.leads.questions().map(card => card.session), ...this.leads.requests().map(row => row.session),
      ...this.leads.concerns().map(card => card.session), ...this.replies().map(({ card }) => card.session),
      ...this.ready().map(card => card.session),
    ]);
    const visible = this.threads.rows().filter(row => !pinned.has(row.session.id));
    return [
      { title: 'Needs attention', rows: visible.filter(row => row.session.status === 'attention' || row.session.status === 'failed') },
      { title: 'New replies', rows: visible.filter(row => row.session.status === 'review') },
      { title: 'Under way', rows: visible.filter(row => row.session.status === 'running' || row.session.status === 'queued') },
    ].filter(section => section.rows.length);
  });
  protected readonly empty = computed(() => !this.leads.count() && !this.replies().length && !this.ready().length && !this.sectionRows().length);
  protected readonly more = computed(() => [
    this.leads.requests(), this.leads.questions(), this.leads.concerns(), this.ready(), this.replies(),
    ...this.sectionRows().map(section => section.rows),
  ].some(rows => rows.length > this.limit()));

  protected async decide(note: string): Promise<void> {
    const route = this.route(), selected = this.goal(), index = this.leads.pick();
    if (!selected?.question?.choice.options[index] || !this.hub.scope() || this.nav.route() !== route || this.leads.disabled()) return;
    const ok = await this.leads.decide({ kind: 'option', index, ...(note.trim() ? { note: note.trim() } : {}) });
    if (ok && this.nav.route() === route) this.nav.back();
  }
}
