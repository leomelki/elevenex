import type { FoundRepository, StartOptions } from '@elevenex/shared';
import { describe, expect, it } from 'vitest';
import { findRepositories, folderPlace, isLocation, placeLine, repositoryPlace, samePlace } from './start-place';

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
  it('compares places by what they are', () => {
    expect(samePlace({ kind: 'project', id: 1, name: 'A' }, { kind: 'project', id: 1, name: 'B' })).toBe(true);
    expect(samePlace({ kind: 'project', id: 1, name: 'A' }, repositoryPlace(found('a')))).toBe(false);
    expect(samePlace(null, null)).toBe(true);
  });
});
