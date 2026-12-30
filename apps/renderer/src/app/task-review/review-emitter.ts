import type { Emitter, LanguageFn } from 'highlight.js';
import hljs from 'highlight.js/lib/core';
import type { CodeSpan } from '../views';
import type { Grammar } from './review-languages';

type Token = CodeSpan['token'];

function palette(scope: string): Token {
  switch (scope.split('.', 1)[0]) {
    case 'keyword': case 'type': case 'literal': case 'meta': case 'doctag':
    case 'section': case 'strong': case 'bullet': case 'deletion': return 'keyword';
    case 'attr': case 'attribute': case 'property': case 'title': case 'built_in':
    case 'symbol': case 'variable': case 'name': case 'link': case 'addition': return 'function';
    case 'string': case 'regexp': case 'code': case 'emphasis': return 'string';
    case 'number': return 'number';
    case 'comment': case 'quote': return 'comment';
    default: return undefined;
  }
}

// Highlight.js 11 calls both scope and node methods. Collect text directly,
// without building an HTML tree, escaping source or parsing generated markup.
class ReviewEmitter implements Emitter {
  readonly spans: CodeSpan[] = [];
  private readonly scopes: Token[] = [];

  startScope(name: string): void { this.scopes.push(palette(name) ?? this.scopes.at(-1)); }
  endScope(): void { this.scopes.pop(); }
  openNode(name: string): void { this.startScope(name); }
  closeNode(): void { this.endScope(); }

  addText(text: string): void {
    if (!text) return;
    const token = this.scopes.at(-1);
    const previous = this.spans.at(-1);
    if (previous && previous.token === token) {
      this.spans[this.spans.length - 1] = { text: previous.text + text, token };
    } else {
      this.spans.push({ text, token });
    }
  }

  __addSublanguage(emitter: Emitter): void {
    if (emitter instanceof ReviewEmitter) this.spans.push(...emitter.spans);
  }

  finalize(): void { this.scopes.length = 0; }
  toHTML(): string { return ''; }
}

export function grammarTokenizer(language: Grammar, definition: LanguageFn) {
  // Isolate grammars so embedded code never depends on which files were opened first.
  const instance = hljs.newInstance();
  instance.configure({ __emitter: ReviewEmitter });
  instance.registerLanguage(language, definition);
  return (text: string): readonly CodeSpan[] | undefined => {
    const result = instance.highlight(text, { language, ignoreIllegals: true });
    if (result.errorRaised || result.illegal || !(result._emitter instanceof ReviewEmitter)) return undefined;
    return result._emitter.spans;
  };
}
