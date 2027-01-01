import { describe, expect, it } from 'vitest';
import { failLaunch, prepareLaunch } from './launch';

describe('phone startup recovery', () => {
  for (const kind of ['connect', 'invalid', 'browser'] as const) {
    it('keeps only the safe exit after a ' + kind + ' document loses its marker', () => {
      const doc = document.implementation.createHTMLDocument();
      doc.body.innerHTML = `<main id="phone-launch"><h1></h1><p></p>
        <a hidden href="/phone/machines" target="_top">Back to Machines</a>
        <a hidden href="/">Reload Elevenex</a></main>`;
      prepareLaunch(doc, kind);
      const link = doc.querySelector('a');
      expect(doc.links).toHaveLength(1);
      expect(link?.hidden).toBe(false);
      expect(link?.getAttribute('href')).toBe(kind === 'browser' ? '/' : '/phone/machines');
      expect(failLaunch(doc)).toBe(true);
      expect(doc.querySelector('a')).toBe(link);
      expect(doc.querySelector('h1')?.textContent).toContain('Couldn’t start');
      expect(doc.body.textContent?.includes('Machines')).toBe(kind !== 'browser');

      doc.querySelector('main')?.remove();
      expect(failLaunch(doc)).toBe(false);
      expect(doc.links).toHaveLength(0);
    });
  }
});
