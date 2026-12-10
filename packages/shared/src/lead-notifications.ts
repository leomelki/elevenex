/**
 * Desktop notifications for Leads (plan §4.14): the renderer reports newly
 * observed decisions for its own scope. The bridge also accepts legacy health
 * notices, which main discards. Main decides whether
 * and how to show them (dedupe across windows, 30 s coalescing per lead) and
 * reports a click back to the window that raised it. There is deliberately no
 * generic notification method: only these two typed notice kinds exist.
 */
import { choice, integer, list, optional, record, string, type Reader, type Value } from './lead-contract-values';

const id = integer(1);

const decisionNotice = record({
  kind: choice('decision'),
  decisionId: id,
  leadId: id,
  leadTitle: string(200, 1),
  /** One line, as the decision states it. */
  question: string(300, 1),
});

const leadNotice = record({
  kind: choice('lead'),
  leadId: id,
  leadTitle: string(200, 1),
  health: choice('stuck', 'failed'),
  pendingUpdates: optional(integer(0, 10_000)),
});

export type LeadDecisionNotice = Value<typeof decisionNotice>;
export type LeadHealthNotice = Value<typeof leadNotice>;
export type LeadAttentionNotice = LeadDecisionNotice | LeadHealthNotice;

/** Notices per report; a window reports only what changed since its last read. */
export const LEAD_NOTICE_LIMIT = 20;

/** Runtime validation for `leads:notify-attention`; throws on anything else. */
export const readLeadAttentionNotices: Reader<readonly LeadAttentionNotice[]> = list(raw => {
  const kind = raw && typeof raw === 'object' ? Reflect.get(raw, 'kind') : undefined;
  if (kind === 'decision') return decisionNotice(raw);
  if (kind === 'lead') return leadNotice(raw);
  throw new TypeError('Invalid Leads notice.');
}, LEAD_NOTICE_LIMIT);

/** Where a clicked notification leads. */
export type LeadNotificationTarget =
  | { readonly kind: 'decision'; readonly decisionId: number; readonly leadId: number }
  | { readonly kind: 'lead'; readonly leadId: number };

export interface LeadNotificationActivation {
  /** The scope that raised it; a window ignores activations for another scope. */
  readonly scopeId: string;
  readonly target: LeadNotificationTarget;
}

export type LeadNotificationInvokeContracts = {
  'leads:notify-attention': { args: [scopeId: string, notices: readonly LeadAttentionNotice[]]; result: void };
};

export type LeadNotificationEventContracts = {
  'leads:notification-activated': LeadNotificationActivation;
};

export type LeadNotificationBridge = {
  /** Optional: older desktops omit it and no system notification is shown. */
  notifyLeadAttention?(scopeId: string, notices: readonly LeadAttentionNotice[]): Promise<void>;
  onLeadNotificationActivated?(listener: (activation: LeadNotificationActivation) => void): () => void;
};
