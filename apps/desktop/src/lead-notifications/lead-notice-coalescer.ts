import type { LeadAttentionNotice, LeadDecisionNotice, LeadNotificationTarget } from '@elevenex/shared';

/** One notification per lead within this window; later notices update it quietly. */
export const LEAD_NOTICE_COALESCE_MS = 30_000;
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
  readonly count: number;
  readonly shownAt: number;
  readonly notice: ShownLeadNotice;
}

/**
 * Turns the notices that windows report into system notifications (plan §4.14):
 * each decision is shown once per backend, even when
 * several windows report it; notices for one lead within 30 s update a single
 * notification. Electron-free so the policy is testable; the owner supplies
 * `show` and `activate` and must call `dispose`.
 */
export class LeadNoticeCoalescer {
  private readonly seen = new Set<string>();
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
      if (notice.kind !== 'decision') continue;
      const key = backend + '|decision:' + notice.decisionId;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      if (this.seen.size > seenLimit) this.seen.delete(this.seen.values().next().value!);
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

  private add(windowId: number, scopeId: string, groupKey: string, notice: LeadDecisionNotice, now: number): void {
    const previous = this.groups.get(groupKey);
    const recent = previous && previous.windowId === windowId && now - previous.shownAt < LEAD_NOTICE_COALESCE_MS ? previous : null;
    const count = (recent?.count ?? 0) + 1;
    const target: LeadNotificationTarget = { kind: 'decision', decisionId: notice.decisionId, leadId: notice.leadId };
    const content = {
      title: count === 1 ? notice.leadTitle + ' needs your decision' : notice.leadTitle + ': ' + count + ' decisions',
      body: notice.question,
      silent: !!recent,
    };
    previous?.notice.close();
    this.groups.delete(groupKey);
    const shown = this.environment.show(content, () => {
      if (this.groups.get(groupKey)?.notice === shown) this.groups.delete(groupKey);
      shown.close();
      this.environment.activate(windowId, scopeId, target);
    });
    this.groups.set(groupKey, {
      windowId, count,
      shownAt: recent?.shownAt ?? now, notice: shown,
    });
    while (this.groups.size > groupLimit) {
      const [oldest, group] = this.groups.entries().next().value!;
      group.notice.close();
      this.groups.delete(oldest);
    }
  }
}
