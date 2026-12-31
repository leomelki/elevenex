import { ChangeDetectionStrategy, Component, Injector, afterNextRender, computed, inject, input, viewChild } from '@angular/core';
import { unread } from '../../leads/goal-view';
import { ButtonComponent, FittedHighlightDirective, IconComponent, StatusGlyphComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { DecisionComponent } from './decision.component';
import { DeskPlan } from './desk-plan';
import { sections, type LeadRoute, type Section } from './desk-model';
import { LeadProgressComponent } from './lead-progress.component';
import { LeadTeamComponent } from './lead-team.component';
import { LeadManageComponent } from './lead-manage.component';
import { LeadRepliesComponent } from './lead-replies.component';
import { LeadMessageComponent } from './lead-message.component';

@Component({
  selector: 'ex-phone-desk-lead',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, FittedHighlightDirective, ButtonComponent, IconComponent, StatusGlyphComponent,
    DecisionComponent, LeadProgressComponent, LeadTeamComponent, LeadManageComponent, LeadRepliesComponent, LeadMessageComponent],
  templateUrl: './desk-lead.component.html',
  styleUrls: ['./desk-fields.css', './desk-lead.component.css'],
})
export class DeskLeadComponent {
  readonly route = input.required<LeadRoute>();
  protected readonly plan = new DeskPlan(this.route);
  protected readonly nav = this.plan.hub.nav;
  protected readonly sections = sections;
  protected readonly section = computed(() => this.plan.place().section());
  protected readonly waiting = computed(() => this.plan.talks().some(talk => unread(talk) || talk.held));
  protected readonly choice = viewChild(DecisionComponent);
  protected readonly page = viewChild.required(PhonePageComponent);
  private readonly composer = viewChild(LeadMessageComponent);
  private readonly injector = inject(Injector);
  protected readonly canConfirm = computed(() => !!this.plan.hub.scope() && !this.plan.outdated() &&
    !this.plan.loading() && !this.plan.error() && !this.plan.pending());
  protected readonly problem = computed(() => this.plan.hub.error() || this.plan.error() || (!this.plan.loading() && this.plan.goal() &&
    this.plan.hub.task() &&
    this.plan.hub.scope() && this.plan.outdated() ? 'The plan changed. Refresh to see the latest work.' : ''));

  protected follow(id: string): void {
    this.plan.compose({ kind: 'reply', id });
    this.composer()?.focus();
  }

  protected show(section: Section, feedback = false): void {
    this.plan.place().section.set(section);
    this.page().jumpToTop();
    if (feedback && section === 'Replies') afterNextRender(() => {
      if (this.plan.current()) this.composer()?.focus();
    }, { injector: this.injector });
  }
}
