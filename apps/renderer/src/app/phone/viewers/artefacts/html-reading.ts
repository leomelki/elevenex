export interface Reading {
  readonly text: string;
  readonly anchor?: { readonly source: number; readonly tagEnd: number; readonly reading: number };
}

const structural = /^(?:article|aside|blockquote|br|div|footer|h[1-6]|header|hr|li|main|nav|p|pre|section|tr|ul|ol)$/;
const hidden = /^(?:head|script|style|template|svg|iframe|object|noscript)$/;
const named = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' ']]);

function entities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#(?:x[\da-f]{1,6}|\d{1,7}));/gi, (whole, entity: string) => {
    if (!entity.startsWith('#')) return named.get(entity.toLowerCase()) ?? whole;
    const value = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : whole;
  });
}

/** Extract static prose and a literal ID without creating a DOM, fetching resources or interpreting scripts.
 * This intentionally does not repair malformed HTML. The exact source remains available. */
export function inspectHtml(source: string, part?: string): Reading {
  const opening = /<\/?([a-z][\w:.-]*)/iy;
  const attribute = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/gy;
  let at = 0, text = '', skip = '', anchor: Reading['anchor'];
  while (at < source.length) {
    const next = source.indexOf('<', at);
    const end = next < 0 ? source.length : next;
    if (!skip && end > at) {
      const content = entities(source.slice(at, end)).replace(/\s+/g, ' ');
      text += !text || text.endsWith('\n') ? content.trimStart() : content;
    }
    if (next < 0) break;
    at = next + 1;
    if (source.startsWith('!--', at)) {
      const close = source.indexOf('-->', at + 3);
      if (close < 0) break;
      at = close + 3;
      continue;
    }
    if (source[at] === '!') {
      const close = source.indexOf('>', at);
      if (close < 0) break;
      at = close + 1;
      continue;
    }
    opening.lastIndex = next;
    const match = opening.exec(source);
    if (!match) { if (!skip) text += '<'; continue; }
    const tag = match[1]!.toLowerCase(), closing = source[at] === '/';
    at = opening.lastIndex;
    let found = false;
    while (at < source.length && source[at] !== '>') {
      attribute.lastIndex = at;
      const pair = attribute.exec(source);
      if (!pair) { at++; continue; }
      if (part && pair[1]!.toLowerCase() === 'id' && entities(pair[2] ?? pair[3] ?? pair[4] ?? '') === part) found = true;
      at = attribute.lastIndex;
    }
    at++;
    if (skip) {
      if (closing && tag === skip) skip = '';
      continue;
    }
    if (hidden.test(tag)) { if (!closing) skip = tag; continue; }
    if (structural.test(tag) && text && !text.endsWith('\n')) text += '\n';
    if (!closing && found && !anchor) anchor = { reading: text.length, source: next, tagEnd: at };
    if (!closing && tag === 'li') text += '• ';
    if (closing && (tag === 'td' || tag === 'th')) text += '\t';
  }
  return { text: text.trimEnd(), anchor };
}

export function highlight(text: string, at?: number, stop = text.length) {
  if (at === undefined || at >= text.length) return { before: text, selected: '', after: '' };
  const newline = text.indexOf('\n', at + 1), end = Math.min(at + 240, stop, newline < 0 ? text.length : newline);
  return { before: text.slice(0, at), selected: text.slice(at, end), after: text.slice(end) };
}
