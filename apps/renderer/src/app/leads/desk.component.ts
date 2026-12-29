import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal } from '@angular/core';
import type { LeadCard } from '@elevenex/shared';
import { ComposerComponent } from '../conversation';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, IconComponent, SkeletonComponent, StatusGlyphComponent } from '../ui';
import { LeadQuestionComponent } from './lead-question.component';
import { LeadStore } from './lead.store';

@Component({
  selector:'ex-desk', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl:'./desk.component.html', styleUrl:'./desk.component.css',
  imports:[ButtonComponent, IconComponent, SkeletonComponent, StatusGlyphComponent, ProjectMarkComponent, ComposerComponent, LeadQuestionComponent],
})
export class DeskComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly deskId = this.leads.workspace.deskQuestion;
  protected readonly deferred = computed(() => this.leads.cards().filter(c => c.question?.deferred));
  protected readonly draft = linkedSignal({ source:this.deskId, computation:id => this.leads.draft('desk-' + id) });
  protected readonly position = computed(() => this.leads.questions().findIndex(c => c.question?.id === this.deskId()) + 1);
  protected reason(card: LeadCard) {
    const q = card.question;
    if (!q) return card.next;
    return q.urgent ? 'Time sensitive' : q.blocked ? q.blocked + (q.blocked === 1 ? ' task waits' : ' tasks wait') : q.reason;
  }
  protected update(text:string) { this.draft.set(text); this.leads.write('desk-' + this.deskId(), text); }
  protected async ask(text:string) {
    const id = this.deskId();
    if (!id) return;
    const receipt = await this.leads.command({ action:'tell', mode:'auto', question:id, text });
    if (receipt && id === this.deskId() && this.draft().trim() === text.trim()) this.update('');
  }
}
