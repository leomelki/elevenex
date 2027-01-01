import { signal } from '@angular/core';
import { invalidResponse } from '../../backend/http/transport';
import { boolean, count, list, object, required, text } from '../../backend/http/workspace-values';
import type { PhoneEngine } from '../host/phone-engine';
import { accepted, safePath, sensitive, type Checkout } from './code-read';

export interface FileMatch {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly snippet?: string;
}

export interface SearchQuery {
  readonly query: string;
  readonly mode: 'names' | 'text';
  readonly matchCase: boolean;
  readonly word: boolean;
}

const maxNames = 100;
const maxMatches = 300;

function resultPath(value: unknown, folder: string): string {
  const full = required(value, 4096);
  if (!full.startsWith(folder === '/' ? '/' : folder + '/') || !safePath(full.slice(1))) throw invalidResponse();
  return full.slice(1);
}

function textPage(value: unknown, folder: string, known?: string) {
  const raw = object(value), id = required(raw['id'], 36);
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(id) || known && id !== known) throw invalidResponse();
  const matches = list(raw['rows'], 100, item => {
    const row = object(item), path = resultPath(row['path'], folder);
    const line = count(row['line']), start = count(row['start']), end = count(row['end']);
    if (end <= start || end > 100_000_000 || line > 100_000_000) throw invalidResponse();
    // The host may have clipped a long line. The offsets always refer to the full file.
    const snippet = text(row['text'], 2048);
    return { path, line: line + 1, column: start + 1, snippet: sensitive(path) ? undefined : snippet };
  });
  return { id, matches, done: boolean(raw['done']), limited: boolean(raw['limited']),
    error: raw['error'] === undefined ? '' : text(raw['error'], 1000) };
}

/** A text cursor is single-use. Only request its next page after consuming the previous one. */
export class FileSearch {
  readonly rows = signal<readonly FileMatch[]>([]);
  readonly loading = signal(false);
  readonly more = signal(false);
  readonly limited = signal(false);
  readonly error = signal('');
  readonly stopped = signal(false);
  private active?: AbortController;
  private cursor?: string;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly engine: PhoneEngine, private readonly target: Checkout, private readonly folder: string) {}

  run(input: SearchQuery, delay = 250): void {
    this.cancel();
    this.stopped.set(false);
    this.error.set('');
    this.rows.set([]);
    this.limited.set(false);
    if (!input.query) return;
    this.loading.set(true);
    const controller = this.active = new AbortController();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (input.mode === 'names') void this.names(input.query, controller.signal);
      else void this.find(controller.signal, input);
    }, delay);
  }

  next(): void {
    if (!this.active || !this.cursor || !this.more() || this.loading()) return;
    this.more.set(false);
    this.loading.set(true);
    void this.find(this.active.signal);
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.active?.abort();
    this.active = undefined;
    if (this.cursor) this.release(this.cursor);
    this.cursor = undefined;
    this.more.set(false);
    this.loading.set(false);
    this.stopped.set(true);
  }

  private release(id: string): void {
    void this.engine.request(this.target, { kind: 'code', operation: 'search-cancel',
      body: { identity: this.target.identity, id } }, accepted).catch(() => undefined);
  }

  private async names(query: string, signal: AbortSignal): Promise<void> {
    const folder = '/' + this.folder;
    const result = await this.engine.request(this.target, { kind: 'code', operation: 'filenames',
      body: { identity: this.target.identity, query, folder, useIgnoreFiles: true, limit: maxNames } }, value => {
      const row = object(value);
      const paths = list(row['paths'], maxNames, path => resultPath(path, folder));
      if (new Set(paths).size !== paths.length) throw invalidResponse();
      return { rows: paths.map(path => ({ path })), limited: boolean(row['limited']) };
    }, { signal, limit: 512 * 1024 });
    if (signal.aborted) return;
    this.loading.set(false);
    if (!result.ok) this.error.set(result.error.message);
    else {
      this.rows.set(result.value.rows);
      this.limited.set(result.value.limited);
    }
  }

  private async find(signal: AbortSignal, input?: SearchQuery): Promise<void> {
    const identity = this.target.identity, folder = '/' + this.folder;
    let emptyPages = 0;
    do {
      const id = this.cursor;
      if (!id && !input) return;
      const result = await this.engine.request(this.target, id ?
        { kind: 'code', operation: 'search-page', body: { identity, id } } :
        { kind: 'code', operation: 'search', body: { identity, folder, query: input!.query,
          useIgnoreFiles: true, limit: maxMatches, caseSensitive: input!.matchCase, word: input!.word } },
      value => textPage(value, folder, id), { signal, limit: 512 * 1024 });
      if (signal.aborted) {
        if (!id && result.ok && !result.value.done) this.release(result.value.id);
        return;
      }
      if (!result.ok) {
        if (id) this.release(id);
        this.cursor = undefined;
        this.error.set(result.error.message);
        break;
      }
      const page = result.value;
      const positions = new Set(this.rows().map(item => [item.path, item.line, item.column].join(':')));
      for (const match of page.matches) positions.add([match.path, match.line, match.column].join(':'));
      if (positions.size !== this.rows().length + page.matches.length) {
        if (!page.done) this.release(page.id);
        this.cursor = undefined;
        this.error.set('Search returned a repeated result. Start the search again.');
        break;
      }
      const remaining = maxMatches - this.rows().length;
      this.rows.update(rows => [...rows, ...page.matches.slice(0, remaining)]);
      this.cursor = page.done ? undefined : page.id;
      if (page.error) this.error.set(page.error);
      if (page.limited || page.matches.length > remaining) this.limited.set(true);
      if (this.cursor && (page.error || this.rows().length === maxMatches)) {
        this.release(this.cursor);
        this.cursor = undefined;
        this.limited.set(true);
      }
      // A quiet scan can produce empty pages. Back off to a user-initiated continuation.
      if (page.matches.length || ++emptyPages >= 8) break;
    } while (this.cursor);
    this.loading.set(false);
    this.more.set(!!this.cursor);
  }
}
