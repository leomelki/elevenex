import { codeTokens } from '../conversation';
import type { CodeSpan } from '../views';
import { grammars, reviewLanguage, type Grammar } from './review-languages';

export type ReviewTokenizer = (text: string) => readonly CodeSpan[] | undefined;
const MAX_LINE = 512;
const CACHE_LINES = 512;
const CACHE_SPANS = 4096;

async function loadGrammar(language: Grammar): Promise<ReviewTokenizer> {
  const [adapter, grammar] = await Promise.all([import('./review-emitter'), grammars[language]()]);
  return adapter.grammarTokenizer(language, grammar.default);
}

function eligible(text: string): boolean {
  return text.length <= MAX_LINE && /\S/.test(text);
}

/** One owner per review. Cache only the lexer output, never line IDs, lint or diff state. */
export class ReviewSyntax {
  private readonly pending = new Map<Grammar, Promise<ReviewTokenizer | undefined>>();
  private readonly loaded = new Map<Grammar, ReviewTokenizer>();
  private readonly recent = new Map<string, readonly CodeSpan[] | undefined>();
  private spanCount = 0;

  constructor(private readonly load = loadGrammar) {}

  clear(): void {
    this.recent.clear();
    this.spanCount = 0;
  }

  forFile(path: string, lines: readonly { text: string }[]): ReviewTokenizer | Promise<ReviewTokenizer | undefined> | undefined {
    const language = reviewLanguage(path);
    if (!language || !lines.some(line => eligible(line.text))) return undefined;
    if (language === 'html' || language === 'css' || language === 'typescript') {
      return this.cached(language, text => codeTokens(text, language).map(({ text, kind }) =>
        kind === 'plain' ? { text } : { text, token: kind }));
    }

    const existing = this.loaded.get(language) ?? this.pending.get(language);
    if (existing) return existing;
    const pending = this.load(language).then(tokenize => {
      const cached = this.cached(language, tokenize);
      this.loaded.set(language, cached);
      return cached;
    }).catch(() => undefined).finally(() => this.pending.delete(language));
    this.pending.set(language, pending);
    return pending;
  }

  private cached(language: string, tokenize: ReviewTokenizer): ReviewTokenizer {
    return text => {
      if (!eligible(text)) return undefined;
      const key = language + ':' + text;
      if (this.recent.has(key)) {
        const spans = this.recent.get(key);
        this.recent.delete(key);
        this.recent.set(key, spans);
        return spans;
      }
      let spans: readonly CodeSpan[] | undefined;
      try {
        const result = tokenize(text);
        // Reject partial output if a malformed fragment or a grammar change drops source.
        if (result?.some(span => span.token) && result.map(span => span.text).join('') === text) spans = result;
      } catch {
        // Highlighting is optional. A broken grammar must never hide a diff.
      }
      this.recent.set(key, spans);
      this.spanCount += spans?.length ?? 0;
      while (this.recent.size > CACHE_LINES || this.spanCount > CACHE_SPANS) {
        const oldest = this.recent.keys().next().value!;
        this.spanCount -= this.recent.get(oldest)?.length ?? 0;
        this.recent.delete(oldest);
      }
      return spans;
    };
  }
}
