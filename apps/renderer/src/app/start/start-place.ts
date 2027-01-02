import type { FoundRepository, StartOptions } from '@elevenex/shared';
import type { FolderEntry } from '../projects';

/** Where the first message starts to work. */
export type StartPlace =
  | { readonly kind: 'project'; readonly id: number; readonly name: string }
  | { readonly kind: 'repository'; readonly path: string; readonly name: string }
  /** Cloned or set up first, because the machine does not have it as a repository yet. */
  | { readonly kind: 'setup'; readonly path: string; readonly name: string; readonly clone?: string }
  /** Said in the message. The engine finds it there, and clones an address that is not here yet. */
  | { readonly kind: 'text'; readonly name: string };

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
  const key = (place: StartPlace) => place.kind === 'project' ? 'project ' + place.id : place.kind === 'text' ? 'text ' + place.name : 'path ' + place.path;
  return a && b ? key(a) === key(b) : a === b;
}

/** With `.git` at its end, or a page of a repository on one of the large hosts. */
const ADDRESS = /(?:https:\/\/|ssh:\/\/|git@)[\w.@:~/-]*?([\w.-]+)\.git(?![\w-])|(?:^|[\s(<"'`]|https?:\/\/)(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\/[\w.-]+\/([\w-]+(?:\.[\w-]+)*)/iu;
const FOLDER = /(?:^|[\s("'`])((?:~|[a-z]:)?[\\/][^\s\\/"'`()]+[\\/][^\s"'`()]*)/iu;
/** Pages and addresses. Words in them name nothing here. */
const ELSEWHERE = /\b[a-z]+:\/\/\S+|\bgit@\S+|(?<![\w.-])(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\/\S+/giu;
const plain = (path: string): string => path.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase();

// The engine reads names by the same rule (`mention.rs`, and `mentions.json` beside it). Change both together.
/** Names that people also use for what is inside another repository, and words that often follow those of `INTO`. */
const COMMON = new Set(('admin agent agents android api apis app application applications apps assets auth back back-end backend backup billing blog bot build calendar case ' +
  'chat checkout cli client clients code common company component components config core course customer customers dashboard data database default demo ' +
  'deploy design desktop dev docs documentation e-mail editor email engine example examples export file files first form forms front-end frontend game ' +
  'games general git hello home image images import infra ios landing last learn lib library list login mail main media menu message messages mobile ' +
  'model models module modules music new next notes office old order orders outils package packages page pages payment payments phone photos place ' +
  'platform player playground plugin plugins portfolio product production products profile project projects projekt projekte projet projets prototype ' +
  'python react release repo report reports rust same sandbox script scripts sdk search seite server servers serveur service services settings setup ' +
  'shared shop site sites source src staging start store style styles support sync system table tasks team temp template templates test testing tests ' +
  'theme time tmp to-do todo tool tools top ui update user users utils video videos web website websites work worker workers workspace world').split(' '));
/** After these people say where something is, in a few languages: "the typo in", "la faute dans". */
const INTO = new Set('in on of for to the dans sur de du des pour à au aux le la les im auf von vom für zu zum zur der die das dem den en del para al el los las'.split(' '));
/** Beside one of these, a name is meant as one. */
const KINDS = new Set('repo repository project codebase projet dépôt projekt proyecto repositorio'.split(' '));
const QUOTE = '["\'`“”«»‘’]', QUOTED = [new RegExp(QUOTE + '$', 'u'), new RegExp('^' + QUOTE, 'u')] as const;
/** Parts of a name would make it another one. A dot ends a sentence unless something follows it. */
const JOINED = [/[\p{L}\p{N}_-]$/u, /^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u] as const;
const bare = (word: string | undefined): string => (word ?? '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/** Where a text names this repository, both in lower case. Marked as a name it always counts: in quotes, after an `@`, or
 * beside a word like repository. Unmarked it counts if it is not written like a word, or if it follows one like `in`.
 * Neither goes for a name that is also an ordinary word. */
function namedAt(text: string, name: string): number | undefined {
  const length = [...name].length, ordinary = length < 4 || COMMON.has(name), own = /[-_.\d]/u.test(name);
  for (let at = text.indexOf(name); length > 1 && at >= 0; at = text.indexOf(name, at + name.length)) {
    const before = text.slice(0, at), after = text.slice(at + name.length);
    if (JOINED[0].test(before) || JOINED[1].test(after)) continue;
    const last = before.trimEnd().split(/\s+/u).at(-1), next = after.trimStart().split(/\s+/u)[0];
    if (QUOTED[0].test(before) && QUOTED[1].test(after) || before.endsWith('@') || KINDS.has(bare(last)) || KINDS.has(bare(next))) return at;
    if (!ordinary && (own || /\s$/u.test(before) && INTO.has((last ?? '').replace(/^[^\p{L}\p{N}]+/u, '')))) return at;
  }
  return undefined;
}
/** Where a text has the path of a repository, or of something in it. Those with a space are in no list of words. */
function pathAt(text: string, path: string): number | undefined {
  for (let at = text.indexOf(path); path && at >= 0; at = text.indexOf(path, at + path.length)) if (!JOINED[1].test(text.slice(at + path.length))) return at;
  return undefined;
}

/** Where a message says that its work is: a folder, the repository that it names first, or else the address of one that is
 * not known here. What is known is sent as its path. So the engine starts where the line under the field says, and reads
 * the text only for the other two. */
export function writtenPlace(text: string, repositories: readonly FoundRepository[]): StartPlace | null {
  const folder = FOLDER.exec(text)?.[1];
  if (folder) {
    const inside = repositories.filter(row => (plain(folder) + '/').startsWith(plain(row.path) + '/')).sort((a, b) => b.path.length - a.path.length)[0];
    return inside ? repositoryPlace(inside) : { kind: 'text', name: 'the folder you named' };
  }
  const whole = plain(text), rest = text.replace(ELSEWHERE, found => ' '.repeat(found.length)).toLowerCase();
  let first: { readonly at: number; readonly row: FoundRepository } | undefined;
  for (const row of repositories) {
    const at = Math.min(namedAt(rest, row.name.toLowerCase()) ?? Infinity, pathAt(whole, plain(row.path)) ?? Infinity);
    // At one place the longest name, and of one name the first of the list.
    if (at < (first?.at ?? Infinity) || first && at === first.at && row.name.length > first.row.name.length) first = { at, row };
  }
  if (first) return repositoryPlace(first.row);
  const address = ADDRESS.exec(text);
  return address && { kind: 'text', name: address[1] ?? address[2]! };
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
    const more = (place.kind === 'project' || place.kind === 'repository') && !older && (options?.repositories.length ?? 0) > 1;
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
