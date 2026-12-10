import type { LeadAttentionNotice, LeadNotificationTarget } from '@elevenex/shared';

/** One notification per lead within this window; later notices update it quietly. */
export const LEAD_NOTICE_COALESCE_MS = 30_000;
/** A lead that recovers and fails again after this long is news again. */
export const LEAD_HEALTH_REPEAT_MS = 10 * 60_000;
const seenLimit = 1000;
const groupLimit = 100;

export interface LeadNoticeContent {
  readonly title: string;
  readonly body: string;
  /** Updates to a notification already on screen don't sound again. */
  readonly silent: boolean;
}

export interface ShownLeadNotice { close(): void }

export interface LeadNoticeEnvironment {
  readonly now: () => number;
  /** Shows a system notification; `activated` runs once when it is clicked. */
  readonly show: (content: LeadNoticeContent, activated: () => void) => ShownLeadNotice;
  /** Focuses the window and tells it where to go. */
  readonly activate: (windowId: number, scopeId: string, target: LeadNotificationTarget) => void;
}

interface Group {
  readonly windowId: number;
  readonly scopeId: string;
  readonly leadTitle: string;
  readonly decisions: readonly { readonly id: number; readonly question: string }[];
  readonly health: 'stuck' | 'failed' | null;
  readonly pendingUpdates: number;
  readonly shownAt: number;
  readonly notice: ShownLeadNotice;
  readonly target: LeadNotificationTarget;
}

/**
 * Turns the notices that windows report into system notifications (plan §4.14):
 * each decision and each lead failure is shown once per backend, even when
 * several windows report it; notices for one lead within 30 s update a single
 * notification. Electron-free so the policy is testable; the owner supplies
 * `show` and `activate` and must call `dispose`.
 */
export class LeadNoticeCoalescer {
  /** `backend|decision:id` and `backend|lead:id` → when it was first shown. */
  private readonly seen = new Map<string, number>();
  /** `backend|lead` → the notification currently representing that lead. */
  private readonly groups = new Map<string, Group>();

  constructor(private readonly environment: LeadNoticeEnvironment) {}

  /**
   * `backend` identifies the machine the scope talks to, so two windows on the
   * same machine share one history.
   */
  report(windowId: number, scopeId: string, backend: string, notices: readonly LeadAttentionNotice[]): void {
    const now = this.environment.now();
    for (const notice of notices) {
      const key = notice.kind === 'decision' ? `${backend}|decision:${notice.decisionId}` : `${backend}|lead:${notice.leadId}`;
      const seenAt = this.seen.get(key);
      if (seenAt !== undefined && (notice.kind === 'decision' || now - seenAt < LEAD_HEALTH_REPEAT_MS)) continue;
      this.remember(key, now);
      this.add(windowId, scopeId, `${backend}|${notice.leadId}`, notice, now);
    }
  }

  /** A closing window takes its notifications with it; a click could no longer land. */
  windowClosed(windowId: number): void {
    for (const [key, group] of this.groups) if (group.windowId === windowId) { group.notice.close(); this.groups.delete(key); }
  }

  dispose(): void {
    for (const group of this.groups.values()) group.notice.close();
    this.groups.clear();
    this.seen.clear();
  }

  private add(windowId: number, scopeId: string, groupKey: string, notice: LeadAttentionNotice, now: number): void {
    const previous = this.groups.get(groupKey);
    const recent = previous && previous.windowId === windowId && now - previous.shownAt < LEAD_NOTICE_COALESCE_MS ? previous : null;
    const decisions = [...(recent?.decisions ?? []), ...(notice.kind === 'decision' ? [{ id: notice.decisionId, question: notice.question }] : [])];
    const health = notice.kind === 'lead' ? notice.health : recent?.health ?? null;
    const pendingUpdates = notice.kind === 'lead' ? notice.pendingUpdates ?? 0 : recent?.pendingUpdates ?? 0;
    const latest = decisions.at(-1);
    // The click goes where the newest words point: the lead when it failed, else the latest decision.
    const target: LeadNotificationTarget = health || !latest ? { kind: 'lead', leadId: notice.leadId } : { kind: 'decision', decisionId: latest.id, leadId: notice.leadId };
    const content = describe(notice.leadTitle, decisions, health, pendingUpdates, !!recent);
    previous?.notice.close();
    this.groups.delete(groupKey);
    const shown = this.environment.show(content, () => {
      if (this.groups.get(groupKey)?.notice === shown) this.groups.delete(groupKey);
      shown.close();
      this.environment.activate(windowId, scopeId, target);
    });
    this.groups.set(groupKey, {
      windowId, scopeId, leadTitle: notice.leadTitle, decisions, health, pendingUpdates,
      shownAt: recent?.shownAt ?? now, notice: shown, target,
    });
    while (this.groups.size > groupLimit) {
      const [oldest, group] = this.groups.entries().next().value!;
      group.notice.close();
      this.groups.delete(oldest);
    }
  }

  private remember(key: string, now: number): void {
    this.seen.delete(key);
    this.seen.set(key, now);
    while (this.seen.size > seenLimit) this.seen.delete(this.seen.keys().next().value!);
  }
}

function describe(
  lead: string, decisions: readonly { readonly question: string }[], health: 'stuck' | 'failed' | null, pendingUpdates: number, update: boolean,
): LeadNoticeContent {
  const silent = update;
  const count = decisions.length;
  if (health && count) {
    return { title: `${lead} needs you`, body: `${count} ${count === 1 ? 'decision' : 'decisions'} · ${health === 'failed' ? 'its last turn failed' : 'it stopped responding'}`, silent };
  }
  if (health) {
    const waiting = pendingUpdates ? `${pendingUpdates} ${pendingUpdates === 1 ? 'update waits' : 'updates wait'} for it. ` : '';
    return { title: health === 'failed' ? `${lead} failed` : `${lead} stopped responding`, body: `${waiting}Retry from Needs you.`, silent };
  }
  if (count === 1) return { title: `${lead} needs your decision`, body: decisions[0]!.question, silent };
  return { title: `${lead}: ${count} decisions`, body: decisions.at(-1)!.question, silent };
}
