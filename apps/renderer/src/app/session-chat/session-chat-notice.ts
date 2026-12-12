import type { SessionChatItem, SessionChatNotice } from '@elevenex/shared';
import type { WorkStep } from '../conversation';

/** Runtime notices only exist on these record kinds; older rows have no `notice`. */
export interface NoticeRecord {
  readonly id: string;
  readonly kind: SessionChatItem['kind'];
  readonly text: string;
  readonly notice: SessionChatNotice;
}

export interface NoticeView {
  readonly kind: SessionChatNotice['kind'];
  readonly tone: SessionChatNotice['tone'];
  readonly title: string;
  readonly detail: string;
  readonly icon: string;
  /** One word that carries the tone for non-colour readers. */
  readonly label: string;
}

const ICONS: Readonly<Record<SessionChatNotice['kind'], string>> = {
  skill: 'file',
  interruption: 'stop',
  background: 'terminal',
  compaction: 'layers',
  permission: 'shield',
  hook: 'plug',
  retry: 'refresh',
  notification: 'chat',
  model: 'bolt',
  agent: 'agent',
};
const LABELS: Readonly<Record<SessionChatNotice['tone'], string>> = {
  info: '',
  success: 'Done',
  warning: 'Warning',
  danger: 'Failed',
};

export function hasNotice(item: Pick<SessionChatItem, 'kind' | 'notice'>): item is NoticeRecord & typeof item {
  return (item.kind === 'system' || item.kind === 'error') && !!item.notice;
}

/** Splits `text` (title, then an optional blank line and detail) using the typed title. */
export function noticeDetail(item: NoticeRecord): string {
  const { text, notice } = item;
  const rest = text.startsWith(notice.title) ? text.slice(notice.title.length) : '';
  return rest.replace(/^\s*\n\n/, '').trim();
}

export function noticeView(item: NoticeRecord): NoticeView {
  const { notice } = item;
  return {
    kind: notice.kind,
    tone: notice.tone,
    title: notice.title,
    detail: noticeDetail(item),
    icon: ICONS[notice.kind],
    label: LABELS[notice.tone],
  };
}

/**
 * A timeline row for a runtime notice. Only danger reads as failed: a user stop,
 * compaction or retry is routine activity, so it stays neutral.
 */
export function noticeStep(item: NoticeRecord, id: string): WorkStep {
  const view = noticeView(item);
  return {
    id,
    kind: 'tool',
    marker: 'event',
    icon: view.icon,
    verb: view.title,
    status: view.tone === 'danger' ? 'failed' : 'done',
    meta: view.tone === 'warning' ? view.label : undefined,
    output: view.detail || undefined,
  };
}

/** A stop can follow partial output. A later reply or error supersedes it. */
export function interruption(records: readonly SessionChatItem[]): NoticeRecord | undefined {
  for (let index = records.length - 1; index >= 0; index--) {
    const item = records[index]!;
    if (hasNotice(item) && item.notice.kind === 'interruption') return item;
    if ((item.kind === 'assistant' && item.text.trim()) || item.kind === 'error') return undefined;
  }
  return undefined;
}
