import { BadRequestException } from '@nestjs/common';
import type { Theme } from '@elevenex/shared';

const themeSuffix = /\n\n<elevenex_artefact_context>Current Elevenex theme: (light|dark)\.<\/elevenex_artefact_context>\s*$/;

export function withArtefactTheme(prompt: string, theme: unknown): string {
  if (theme === undefined) return prompt;
  if (theme !== 'light' && theme !== 'dark') throw new BadRequestException('Invalid artefact display theme.');
  // Keep the native harness's slash command arguments intact.
  if (/^\/[a-z][\w:-]*(?:\s|$)/i.test(prompt.trimStart())) return prompt;
  return `${prompt}\n\n<elevenex_artefact_context>Current Elevenex theme: ${theme}.</elevenex_artefact_context>`;
}

export function splitArtefactTheme(prompt: string): { text: string; theme?: Theme } {
  const suffix = themeSuffix.exec(prompt);
  const theme = suffix?.[1];
  return suffix && (theme === 'light' || theme === 'dark')
    ? { text: prompt.slice(0, suffix.index), theme }
    : { text: prompt };
}
