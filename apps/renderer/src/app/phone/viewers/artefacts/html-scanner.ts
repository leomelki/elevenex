import { TASK_ARTEFACT_TEXT_BYTES } from '@elevenex/shared';

const named = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' ']]);

function entities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#(?:x[\da-f]{1,6}|\d{1,7}));/gi, (whole, entity: string) => {
    if (!entity.startsWith('#')) return named.get(entity.toLowerCase()) ?? whole;
    const value = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : whole;
  });
}

interface Tag {
  readonly tag: string;
  readonly closing: boolean;
  readonly attributes: ReadonlyMap<string, string>;
  readonly source: number;
  readonly tagEnd: number;
}

const hidden = /^(?:head|template|svg|math|object|audio|video|canvas)$/;
const raw = /^(?:script|style|iframe|title|textarea|xmp|noembed)$/;

/** Scan once without constructing a document. Stop at ambiguous quotes or unterminated raw
 * content. In particular a '<' in script text cannot swallow a following noscript fallback. */
export function* scanHtml(source: string): Generator<Tag | string, boolean> {
  if (source.length > TASK_ARTEFACT_TEXT_BYTES) return false;
  const opening = /<\/?([a-z][\w:.-]*)(?=[\s/>])/iy;
  const attribute = /\s*([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/gy;
  const endTag = /\s*\/?>/gy;
  const skipped: string[] = [];
  let at = 0, tokens = 0;
  while (at < source.length) {
    if (++tokens > 8192) return false;
    const next = source.indexOf('<', at);
    const end = next < 0 ? source.length : next;
    if (!skipped.length && end > at) yield entities(source.slice(at, end));
    if (next < 0) break;
    at = next + 1;
    if (source[at] === '!') {
      const comment = source.startsWith('!--', at);
      const close = source.indexOf(comment ? '-->' : '>', at + (comment ? 3 : 1));
      if (close < 0) return false;
      at = close + (comment ? 3 : 1);
      continue;
    }
    opening.lastIndex = next;
    const match = opening.exec(source);
    if (!match) { if (!skipped.length) yield '<'; continue; }
    const tag = match[1]!.toLowerCase(), closing = source[at] === '/';
    at = opening.lastIndex;
    const attributes = new Map<string, string>();
    for (let count = 0; ; count++) {
      endTag.lastIndex = at;
      if (endTag.test(source)) { at = endTag.lastIndex; break; }
      attribute.lastIndex = at;
      const pair = attribute.exec(source);
      if (!pair || count >= 64) return false;
      const name = pair[1]!.toLowerCase();
      if (/^(?:id|href|src|alt|open)$/.test(name) && !attributes.has(name)) {
        const value = pair[2] ?? pair[3] ?? pair[4] ?? '';
        // Resource names and fragments must be literal, with no decoding or URL interpretation.
        attributes.set(name, name === 'alt' ? entities(value.slice(0, 512)) : value);
      }
      at = attribute.lastIndex;
    }
    if (raw.test(tag)) {
      if (!closing) {
        const close = new RegExp('</' + tag + '\\s*>', 'ig');
        close.lastIndex = at;
        if (!close.test(source)) return false;
        at = close.lastIndex;
      }
    } else if (hidden.test(tag)) {
      if (!closing && (tag === 'svg' || tag === 'math') && source[at - 2] === '/') continue;
      if (!closing) skipped.push(tag);
      else if (skipped.at(-1) === tag) skipped.pop();
      if (skipped.length > 24) return false;
    } else if (!skipped.length) yield { tag, closing, attributes, source: next, tagEnd: at };
  }
  return !skipped.length;
}
