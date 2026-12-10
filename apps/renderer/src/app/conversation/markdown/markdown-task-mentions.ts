import { InjectionToken, Pipe, type PipeTransform, type Signal } from '@angular/core';
import type { TaskPeekProvider, TaskPeekSubject, TaskToolRequest } from '../../tasks/navigation/task-tools';

export interface MarkdownTaskMentions {
  readonly matcher: Signal<TaskNameMatcher | null>;
  readonly peek: Signal<TaskPeekProvider | null>;
  open(request: TaskToolRequest): void;
}
/** Only lead conversations supply task references; other Markdown keeps its ordinary text nodes. */
export const MARKDOWN_TASK_MENTIONS = new InjectionToken<MarkdownTaskMentions>('Markdown task mentions');

interface TextPart { readonly text: string; readonly task?: TaskPeekSubject }
type TaskNameMatcher = (text: string) => readonly TextPart[];

export function taskNameMatcher(tasks: readonly TaskPeekSubject[]): TaskNameMatcher | null {
  const names = new Map<string, TaskPeekSubject | null>();
  for (const task of tasks) {
    const name = task.title.trim();
    if (task.taskId && name) names.set(name, names.has(name) ? null : task);
  }
  const terms = [...names.keys()].filter(name => names.get(name)).sort((a, b) => b.length - a.length);
  if (!terms.length) return null;
  const literal = terms.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp('(?<![\\p{L}\\p{N}_])(?:' + literal.join('|') + ')(?![\\p{L}\\p{N}_])', 'gu');
  return text => {
    const parts: TextPart[] = [];
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index > cursor) parts.push({ text: text.slice(cursor, match.index) });
      parts.push({ text: match[0], task: names.get(match[0])! });
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) parts.push({ text: text.slice(cursor) });
    return parts;
  };
}

@Pipe({ name: 'taskMentions' })
export class TaskMentionsPipe implements PipeTransform {
  transform(text: string, match: TaskNameMatcher): readonly TextPart[] { return match(text); }
}
