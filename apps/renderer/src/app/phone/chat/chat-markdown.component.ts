import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { MarkdownComponent, parseMarkdown, type MarkdownEmbed } from '../../conversation';
import { ChatMediaComponent } from './chat-media.component';
import { ChatSession } from './chat-session';

type Section = { text: string } | { media: MarkdownEmbed };

/**
 * Standalone attachment lines use the phone's full-screen media flow. Ask
 * the shared parser which lines are embeds. Never split the text of a fence
 * or display a partial media path from the last line of a streaming reply.
 */
function sections(source: string, streaming: boolean): readonly Section[] {
  if (!source.includes('![')) return [{ text: source }];
  const output: Section[] = [];
  let start = 0, fence = '';
  for (const match of source.matchAll(/^(?:[ \t]*(\x60{3,}|~{3,})[^\r\n]*|!\[[^\r\n]*)/gm)) {
    const [line, marker] = match;
    if (marker) {
      if (fence && marker.startsWith(fence)) fence = '';
      else if (!fence && /^[\w-]*\s*$/.test(line.trimStart().slice(marker.length))) fence = marker;
      continue;
    }
    const index = match.index, end = index + line.length;
    if (fence || streaming && end === source.length) continue;
    const [block] = parseMarkdown(line);
    if (block?.kind !== 'embed') continue;
    if (source.slice(start, index).trim()) output.push({ text: source.slice(start, index) });
    output.push({ media: block });
    start = end;
  }
  if (source.slice(start).trim() || streaming || !output.length) output.push({ text: source.slice(start) });
  return output;
}

@Component({
  selector: 'ex-phone-chat-markdown',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MarkdownComponent, ChatMediaComponent],
  templateUrl: './chat-markdown.component.html',
  styles: ':host { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); white-space: normal; }',
})
export class ChatMarkdownComponent {
  readonly source = input.required<string>();
  readonly streaming = input(false);
  readonly resolveMedia = input(true);
  readonly active = input(true);
  protected readonly session = inject(ChatSession);
  protected readonly sections = computed(() => sections(this.source(), this.streaming()));
}
