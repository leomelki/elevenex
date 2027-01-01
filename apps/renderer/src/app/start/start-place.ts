import type { FoundRepository, StartOptions } from '@elevenex/shared';
import type { FolderEntry } from '../projects';

/** Where the first message starts to work. */
export type StartPlace =
  | { readonly kind: 'project'; readonly id: number; readonly name: string }
  | { readonly kind: 'repository'; readonly path: string; readonly name: string }
  /** Cloned or set up first, because the machine does not have it as a repository yet. */
  | { readonly kind: 'setup'; readonly path: string; readonly name: string; readonly clone?: string };

const nameOf = (path: string): string => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

export function repositoryPlace({ path, name }: Pick<FoundRepository, 'path' | 'name'>): StartPlace {
  return { kind: 'repository', path, name: name || nameOf(path) };
}

/** What somebody picked from the folders of the machine, or the address they pasted. */
export function folderPlace(entry: FolderEntry): StartPlace {
  const { path, clone } = entry, name = entry.name || nameOf(path);
  return clone ? { kind: 'setup', path, name, clone } : entry.git ? { kind: 'repository', path, name } : { kind: 'setup', path, name };
}

/** A folder or an address, rather than words to search for. */
export function isLocation(text: string): boolean {
  return /^(~|[\\/]|[a-z]:[\\/]|https?:\/\/|ssh:\/\/|git@)/i.test(text.trim());
}

export function samePlace(a: StartPlace | null, b: StartPlace | null): boolean {
  if (!a || !b) return a === b;
  return a.kind === 'project' ? b.kind === 'project' && a.id === b.id : b.kind !== 'project' && a.path === b.path;
}

export const PLACES_SHOWN = 50;
/** Every word has to be in the name or the path. Last used comes first, as the engine sends them. */
export function findRepositories(repositories: readonly FoundRepository[], query: string): readonly FoundRepository[] {
  const words = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  const found = words.length ? repositories.filter(row => words.every(word => `${row.name} ${row.path}`.toLowerCase().includes(word))) : repositories;
  return found.slice(0, PLACES_SHOWN);
}

/** One sentence, cut around the name that can be changed. */
export interface PlaceLine {
  readonly before: string;
  readonly name: string;
  readonly after: string;
}

export function placeLine(place: StartPlace | null, options: StartOptions | null, older: boolean): PlaceLine {
  if (place) {
    const more = place.kind !== 'setup' && !older && (options?.repositories.length ?? 0) > 1;
    return {
      before: place.kind === 'setup' && place.clone ? 'Clones' : 'Starts in', name: place.name,
      after: place.kind === 'setup' ? place.clone ? 'and starts there' : 'and sets up Git there' : more ? 'The lead can use your other repositories' : '',
    };
  }
  if (older) return { before: 'Starts in', name: 'a folder you choose', after: '' };
  if (!options) return { before: '', name: '', after: '' };
  return options.searching ? { before: 'Looking for your repositories…', name: 'Choose a folder', after: '' }
    : { before: 'Makes', name: 'a new repository', after: 'for you' };
}
