import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import type { LeadMessage } from '@elevenex/shared';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { describeAge, formatAge } from '../decisions';
import { FeedWindow, LeadFeedStore } from './lead-feed.store';
import { LeadsWorkspace } from './leads-workspace';

const deliveryLabels = {
  queued: 'Message saved',
  waiting: 'Message saved',
  dispatching: 'Sending to lead',
  accepted: 'Received by lead',
  active: 'Working on this message',
  syncing: 'Syncing reply',
  unconfirmed: 'Delivery unconfirmed',
};

/** Only evidence attached to this public post can describe its progress.
 * A busy Lead may be handling an entirely different message or a worker update. */
@Component({
  selector: 'ex-lead-delivery',
  imports: [ButtonComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './lead-delivery.component.html',
  styleUrl: './lead-delivery.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadDeliveryComponent {
  readonly message = input.required<LeadMessage>();
  readonly lane = input.required<FeedWindow>();
  readonly activityRequested = output<LeadMessage>();

  private readonly feed = inject(LeadFeedStore);
  private readonly model = inject(LeadsWorkspace);
  protected readonly labels = deliveryLabels;
  protected readonly phase = computed(() => {
    const { leadId, author, side, delivery, progress } = this.message();
    const lead = this.model.leads.selectedLead();
    if (lead?.id !== leadId || author !== 'user' || side || !delivery || delivery === 'completed' || delivery === 'failed') return null;
    if (this.offline() || (progress?.sessionId && progress.sessionId !== lead.sessionId)) return delivery;
    return progress?.phase ?? delivery;
  });
  protected readonly milestone = computed(() => this.phase() === 'active' ? this.message().progress?.milestone : undefined);
  protected readonly age = computed(() => {
    const at = this.message().progress?.updatedAt;
    if (!at) return null;
    const time = Date.parse(at), now = this.model.now();
    return Number.isFinite(time) ? { short: formatAge(time, now), full: describeAge(time, now) } : null;
  });
  protected readonly offline = computed(() => !this.model.leads.scopeId() || !this.feed.active() ||
    this.lane().pageScope() !== this.model.leads.scopeId());
  protected readonly paused = computed(() => this.model.leads.selectedLead()?.state === 'paused');
  protected readonly activity = computed(() => {
    const lead = this.model.leads.selectedLead(), message = this.message();
    if (!lead?.sessionId || !lead.checkoutWorkspaceId || lead.id !== message.leadId) return null;
    const sessionId = message.progress?.sessionId;
    if (sessionId !== undefined) return sessionId === lead.sessionId ? 'View activity' : null;
    // Older engines lack a source ID. Never describe today's host as the original.
    return this.phase() === 'unconfirmed' && !message.progress && !message.response ? 'Current activity' : null;
  });
  protected readonly checking = computed(() => this.lane().checking() === this.message().id);
  private readonly messageId = computed(() => this.message().id);
  protected readonly feedback = linkedSignal(() => {
    this.messageId();
    this.lane();
    this.phase();
    this.milestone();
    this.model.leads.scopeId();
    return '';
  });

  protected async check(): Promise<void> {
    const message = this.message(), lane = this.lane();
    if (this.offline() || lane.loading()) return;
    this.feedback.set('');
    const outcome = await this.feed.checkDelivery(lane, message);
    if (this.lane() !== lane || this.message().id !== message.id) return;
    if (outcome === 'unavailable') this.feedback.set('Couldn’t verify this message. Try checking again.');
    if (outcome === 'unchanged') this.feedback.set('Status unchanged');
  }
}
