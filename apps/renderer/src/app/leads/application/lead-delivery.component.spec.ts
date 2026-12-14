import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { LeadMessage } from '@elevenex/shared';
import { LeadDeliveryComponent } from './lead-delivery.component';
import { FeedWindow, LeadFeedStore } from './lead-feed.store';
import { LeadsWorkspace } from './leads-workspace';

const request: LeadMessage = {
  leadId: 7, id: 33, rootId: 27, author: 'user', text: 'Can the charge be retried?',
  requestId: 'message', createdAt: '2026-12-10T09:00:00Z', side: false, delivery: 'accepted',
};
const active: LeadMessage = {
  ...request,
  progress: { phase: 'active', sessionId: 901, updatedAt: '2026-12-10T09:02:00Z', milestone: 'Verified one charge.' },
};

function setup() {
  const scopeId = signal<string | null>('scope');
  const lead = { id: 7, state: 'active', thinking: true, working: 2, sessionId: 901, checkoutWorkspaceId: 50 };
  const selectedLead = signal(lead);
  const checkDelivery = vi.fn<LeadFeedStore['checkDelivery']>().mockResolvedValue('unchanged');
  TestBed.configureTestingModule({ providers: [
    { provide: LeadsWorkspace, useValue: { leads: { selectedLead, scopeId }, now: signal(Date.parse('2026-12-10T09:05:00Z')) } },
    { provide: LeadFeedStore, useValue: { active: signal(true), checkDelivery } },
  ] });
  const fixture = TestBed.createComponent(LeadDeliveryComponent);
  const root: HTMLElement = fixture.nativeElement;
  const lane = new FeedWindow({ leadId: 7, view: 'main', rootId: 27 });
  lane.pageScope.set('scope');
  fixture.componentRef.setInput('lane', lane);
  const show = (message: LeadMessage) => {
    fixture.componentRef.setInput('message', message);
    fixture.detectChanges();
  };
  return { root, show, fixture, lead, selectedLead, scopeId, checkDelivery, lane };
}

describe('Lead message delivery', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('distinguishes saved, dispatched, accepted and active even while the lead has two other workers', () => {
    const { root, show } = setup();
    show({ ...request, delivery: 'queued' });
    expect(root.textContent).toContain('Message saved');
    expect(root.textContent).not.toContain('Working');
    expect(root.querySelector('button')).toBeNull();
    show({ ...request, delivery: 'dispatching' });
    expect(root.textContent).toContain('Sending to lead');
    show(request);
    expect(root.textContent).toContain('Received by lead');
    expect(root.textContent).not.toContain('Working');
    show(active);
    expect(root.textContent).toContain('Working on this message');
    expect(root.textContent).toContain('3m');
    expect(root.textContent).toContain('Verified one charge.');
    show({ ...request, delivery: 'completed' });
    expect(root.textContent?.trim()).toBe('');
  });

  it('replaces one plain text update without moving focus and clears it on sync or lost verification', () => {
    const { root, show, selectedLead, lead, scopeId } = setup();
    show(active);
    const check = root.querySelector<HTMLButtonElement>('[data-check-delivery]')!;
    check.focus();
    show({ ...active, progress: { phase: 'active', sessionId: 901, milestone: '<b>Confirmed</b> [Receipt](app://private)' } });
    expect(root.querySelectorAll('[data-delivery-milestone]')).toHaveLength(1);
    expect(root.textContent).toContain('<b>Confirmed</b>');
    expect(root.textContent).not.toContain('Verified one charge');
    expect(root.querySelector('b,a')).toBeNull();
    expect(document.activeElement).toBe(check);
    show({ ...request, progress: { phase: 'syncing', sessionId: 901 } });
    expect(root.textContent).toContain('Syncing reply');
    expect(root.textContent).not.toContain('unconfirmed');
    expect(root.querySelector('[data-delivery-milestone]')).toBeNull();
    selectedLead.set({ ...lead, sessionId: 902 });
    show(active);
    expect(root.querySelector('[data-open-activity], [data-delivery-milestone]')).toBeNull();
    scopeId.set('new lease');
    selectedLead.set(lead);
    show(active);
    expect(root.querySelector('[data-delivery-milestone]')).toBeNull();
    expect(check.getAttribute('aria-disabled')).toBe('true');
    show({ ...active, side: true });
    expect(root.textContent?.trim()).toBe('');
    show({ ...active, author: 'lead' });
    expect(root.textContent?.trim()).toBe('');
  });

  it('offers only a status read and scoped Activity on genuine uncertainty, ignoring legacy resend guidance', async () => {
    const { fixture, root, show, checkDelivery, lane } = setup();
    const unknown: LeadMessage = {
      ...request, delivery: 'unconfirmed', error: 'Check the original conversation before starting a new one.',
      progress: { phase: 'unconfirmed', sessionId: 901 },
    };
    const source = vi.fn();
    fixture.componentInstance.activityRequested.subscribe(source);
    show(unknown);
    expect(root.textContent).toContain('Delivery unconfirmed');
    expect(root.textContent).not.toMatch(/starting a new one|send again|retry/i);
    const check = root.querySelector<HTMLButtonElement>('[data-check-delivery]')!;
    check.click(); await fixture.whenStable();
    expect(checkDelivery).toHaveBeenCalledExactlyOnceWith(lane, unknown);
    expect(root.textContent).toContain('Status unchanged');
    root.querySelector<HTMLButtonElement>('[data-open-activity]')!.click();
    expect(source).toHaveBeenCalledWith(unknown);
    show({ ...unknown, progress: undefined });
    expect(root.textContent).toContain('Current activity');
  });

  it('explains a wait without exposing how work is scheduled or attributing it to the wrong host', () => {
    const { root, show } = setup();
    show({ ...request, delivery: 'queued', progress: {
      phase: 'waiting', reason: 'Waiting for the previous reply in this thread.',
    } });
    expect(root.textContent).toContain('Message saved');
    expect(root.textContent).toContain('Waiting for the previous reply');
    expect(root.textContent).not.toMatch(/queue|parallel|coordinator/i);
    show({ ...request, progress: { phase: 'active' }, response: { sourceMessageId: request.id } });
    expect(root.textContent).toContain('Working on this message');
    expect(root.querySelector('[data-open-activity], [data-delivery-milestone]')).toBeNull();
    show({ ...request, delivery: 'unconfirmed', progress: { phase: 'unconfirmed' }, response: { sourceMessageId: request.id } });
    expect(root.querySelector('[data-check-delivery]')).not.toBeNull();
    expect(root.querySelector('[data-open-activity]')).toBeNull();
    expect(root.textContent).not.toMatch(/queue|parallel|coordinator/i);
  });
});
