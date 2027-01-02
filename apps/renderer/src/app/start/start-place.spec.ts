import type { FoundRepository, StartOptions } from '@elevenex/shared';
import { describe, expect, it } from 'vitest';
import { findRepositories, folderPlace, isLocation, placeLine, repositoryPlace, samePlace, writtenPlace } from './start-place';

const found = (name: string, path = '/code/' + name): FoundRepository => ({ name, path, repoId: null, projectId: null, usedAt: null });
const options = (repositories: readonly FoundRepository[], searching = false): StartOptions => ({ repositories, searching, providers: [], presets: [], defaultPreset: null, catalog: null });
const say = ({ before, name, after }: ReturnType<typeof placeLine>) => [before, name, after].filter(Boolean).join(' ');

describe('where work starts', () => {
  it('says it in one line, for every kind of place', () => {
    const website = repositoryPlace(found('website'));
    expect(say(placeLine(website, options([found('website'), found('api')]), false))).toBe('Starts in website The lead can use your other repositories');
    expect(say(placeLine(website, options([found('website')]), false))).toBe('Starts in website');
    expect(say(placeLine(folderPlace({ path: '/code/notes', git: null }), null, false))).toBe('Starts in notes and sets up Git there');
    expect(say(placeLine(folderPlace({ path: '/code/tool', git: null, clone: 'https://example.com/tool.git' }), null, false))).toBe('Clones tool and starts there');
    expect(say(placeLine(null, options([]), false))).toBe('Makes a new repository for you');
    expect(say(placeLine(null, options([], true), false))).toContain('Looking for your repositories');
    expect(say(placeLine(null, null, false))).toBe('');
  });
  it('finds by every word in the name or path, and never lists more than fit', () => {
    const many = Array.from({ length: 200 }, (_, index) => found('service-' + index));
    expect(findRepositories(many, '')).toHaveLength(50);
    expect(findRepositories([...many, found('website', '/work/client/website')], 'CLIENT web').map(row => row.name)).toEqual(['website']);
  });
  it('tells paths and addresses from words, on every system', () => {
    for (const text of ['~/code', '/srv/app', 'C:\\code\\app', 'https://example.com/a.git', 'git@example.com:a/b.git', 'ssh://host/a']) expect(isLocation(text)).toBe(true);
    for (const text of ['website', 'client web', 'c']) expect(isLocation(text)).toBe(false);
    expect(folderPlace({ path: 'C:\\code\\my app\\', git: 'main' })).toEqual({ kind: 'repository', path: 'C:\\code\\my app\\', name: 'my app' });
  });
  it('reads where the work is from the message, and leaves ordinary words alone', () => {
    const known = [found('shop-api'), found('shop'), found('landing'), { ...found('client', 'C:\\work\\client') }], where = (text: string) => writtenPlace(text, known)?.name;
    expect(where('Fix the login in shop-api, then deploy')).toBe('shop-api');
    expect(where('Show the price on the landing page of the shop')).toBeUndefined();
    expect(where('Look at the landing repository')).toBe('landing');
    expect(where('Compare `shop` with shop-api')).toBe('shop');
    expect(where('Start in C:/work/client/src/main.ts')).toBe('client');
    expect(writtenPlace('Read /srv/other/app.py first', known)).toEqual({ kind: 'text', name: 'the folder you named' });
    for (const [text, name] of [['Read https://git.example.com/team/reports.git please', 'reports'], ['Clone git@example.com:a/tool.git.', 'tool'], ['What does github.com/team/site.js do?', 'site.js'], ['see https://www.github.com/team/app/issues/4', 'app']])
      expect(writtenPlace(text!, known)).toEqual({ kind: 'text', name });
    for (const text of ['/plan the work', 'and/or both', 'see https://example.com/docs/a/b']) expect(where(text)).toBeUndefined();
  });
  it('takes a name after a word like in, unless it is an ordinary one', () => {
    const where = (text: string, ...names: string[]) => writtenPlace(text, names.map((name, index) => found(name, `/code/${index}/${name}`)))?.name ?? null;
    for (const text of ['Fix the typo in analytics', 'Fix the typo in Analytics.', 'Deploy the analytics to production', 'Korrigiere den Fehler im analytics', 'Corrige la faute dans analytics', 'Look in analytics/src/main.ts', 'Fix it in "analytics"'])
      expect([text, where(text, 'shop', 'analytics')]).toEqual([text, 'analytics']);
    for (const text of ['Add analytics to every page', 'Fix the typo in analytics.js', 'Look at pre-analytics', 'In short, analytics are wrong', 'see https://example.com/the/analytics'])
      expect([text, where(text, 'shop', 'analytics')]).toEqual([text, null]);
    // People mean a part of something else.
    for (const name of ['app', 'web', 'api', 'docs', 'test', 'site', 'server', 'client']) {
      expect(where(`Fix the typo in the ${name}`, name)).toBeNull();
      for (const text of [`Fix the typo in \`${name}\``, `Fix @${name}`, `Fix the ${name} repo`, `Fix project ${name}`]) expect([text, where(text, name)]).toEqual([text, name]);
    }
    // The first one that is said, the longest at one place, and of two with one name the one used last.
    expect(where('Move the price from billing-2 to analytics', 'analytics', 'billing-2')).toBe('billing-2');
    expect(where('Look in my shop-api.old', 'shop-api', 'shop-api.old')).toBe('shop-api.old');
    expect(writtenPlace('Fix the typo in analytics', [found('analytics', '/new/analytics'), found('analytics', '/old/analytics')])).toMatchObject({ path: '/new/analytics' });
  });
  it('shows the place that is sent, also when the message names several', () => {
    const known = [found('shop-api'), { ...found('site', 'C:\\my code\\site') }, { ...found('kit', 'C:\\my code\\site\\kit') }], where = (text: string) => writtenPlace(text, known);
    // What is here goes before an address that would have to be cloned first.
    expect(where('Compare https://git.example.com/team/reports.git with shop-api')).toMatchObject({ kind: 'repository', name: 'shop-api' });
    expect(where('Read github.com/team/shop-api first')).toEqual({ kind: 'text', name: 'shop-api' });
    expect(where('Fix C:\\my code\\site\\main.ts, please')).toMatchObject({ kind: 'repository', name: 'site' });
    expect(where('Fix C:\\my code\\site-old\\main.ts')).toBeNull();
  });
  it('agrees with the engine about every example they share', async () => {
    // Specs of a browser app have no types of Node, and this one file is not worth them.
    const files = await import('node:fs' as string) as { existsSync(path: string): boolean; readFileSync(path: string, encoding: 'utf8'): string };
    const engine = '../engine/crates/work/src/find/', table = engine + 'mentions.json';
    expect(files.existsSync(engine + 'mention.rs')).toBe(true);
    if (!files.existsSync(table)) return;
    const examples = JSON.parse(files.readFileSync(table, 'utf8')) as readonly { readonly text: string; readonly repositories: readonly string[]; readonly expected: string | null }[];
    expect(examples.length).toBeGreaterThan(0);
    const read = ({ text, repositories }: (typeof examples)[number]) => {
      const place = writtenPlace(text, repositories.map((name, index) => found(name, `/code/${index}/${name}`)));
      return place && repositories.includes(place.name) ? place.name : null;
    };
    expect(examples.map(row => ({ ...row, expected: read(row) }))).toEqual(examples);
  });
  it('compares places by what they are', () => {
    expect(samePlace({ kind: 'project', id: 1, name: 'A' }, { kind: 'project', id: 1, name: 'B' })).toBe(true);
    expect(samePlace({ kind: 'project', id: 1, name: 'A' }, repositoryPlace(found('a')))).toBe(false);
    expect(samePlace(null, null)).toBe(true);
  });
});
