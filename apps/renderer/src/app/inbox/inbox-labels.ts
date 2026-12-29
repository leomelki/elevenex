import { Pipe, type PipeTransform } from '@angular/core';
import type { InboxOutcome } from '@elevenex/shared';
import { markdownPreview, parseMarkdown } from '../conversation';

/** Keep the queue compact even when a final reply includes an entire report. */
@Pipe({ name: 'inboxLine' })
export class InboxLinePipe implements PipeTransform {
  transform(value: string | undefined, fallback = ''): string {
    const line = value?.slice(0, 400).trim().split(/\r?\n/, 1)[0];
    return line && markdownPreview(parseMarkdown(line)) || fallback;
  }
}

export function ownerLabel(row: InboxOutcome): string {
  return row.owner === 'Owner · ' + row.title ? 'Goal owner' : row.owner;
}
