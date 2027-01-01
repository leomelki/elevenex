export interface SelectionRange {
  readonly start: number;
  readonly end: number;
  readonly direction?: 'backward' | 'forward' | 'none';
}
export interface Edit { readonly text: string; readonly range: SelectionRange }

export function at(start: number, end = start): SelectionRange { return { start, end }; }

export function lineRange(text: string, line: number, column = 1): SelectionRange | undefined {
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) return;
  let start = 0;
  for (let n = 1; n < line; n++) {
    start = text.indexOf('\n', start) + 1;
    if (!start) return;
  }
  const newline = text.indexOf('\n', start), end = newline < 0 ? text.length : newline;
  const offset = start + column - 1;
  // Don't split a surrogate pair when a link points into a supplementary character.
  return offset <= end && !/[\uDC00-\uDFFF]/.test(text.charAt(offset)) ? at(offset, end) : undefined;
}

/** Initial context for comparing a disk change. Avoid splitting very large files into line arrays. */
export function firstDifference(left: string, right: string): number | undefined {
  let line = 1;
  for (let i = 0; i < left.length && i < right.length; i++) {
    if (left[i] !== right[i]) return line;
    if (left[i] === '\n') line++;
  }
  return left.length === right.length ? undefined : line;
}

export function lineStart(text: string, index: number): number {
  return index === 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1;
}

export function position(text: string, offset: number) {
  let line = 1;
  for (let n = text.indexOf('\n'); n >= 0 && n < offset; n = text.indexOf('\n', n + 1)) line++;
  return { line, column: offset - lineStart(text, offset) + 1 };
}

export function wholeLines(text: string, range: SelectionRange): SelectionRange {
  const start = lineStart(text, range.start);
  const end = range.end > range.start && text[range.end - 1] === '\n' ? range.end - 1 : text.indexOf('\n', range.end);
  return at(start, end < 0 ? text.length : end + 1);
}

export function insert(text: string, range: SelectionRange, value: string, close = ''): Edit {
  const middle = close ? text.slice(range.start, range.end) : '';
  const next = range.start + value.length;
  return { text: text.slice(0, range.start) + value + middle + close + text.slice(range.end), range: at(next, next + middle.length) };
}

export function indent(text: string, range: SelectionRange, unit: string, out = false): Edit {
  if (!out && range.start === range.end) return insert(text, range, unit);
  const start = lineStart(text, range.start);
  // A selection ending at the start of the next line doesn't include that line.
  const end = range.end > range.start && text[range.end - 1] === '\n' ? range.end - 1 : range.end;
  const last = text.indexOf('\n', end);
  const block = text.slice(start, last < 0 ? text.length : last);
  let first = 0;
  const changed = block.replace(/^[ \t]*/gm, (space: string, index: number) => {
    const next = !out ? unit + space : space.startsWith('\t') ? space.slice(1) :
      space.slice(Math.min(unit === '\t' ? 1 : unit.length, /^ */.exec(space)![0].length));
    if (index === 0) first = next.length - space.length;
    return next;
  });
  return {
    text: text.slice(0, start) + changed + text.slice(start + block.length),
    range: {
      start: Math.max(start, range.start + first), end: Math.max(start, range.end + changed.length - block.length),
      direction: range.direction,
    },
  };
}

export function newLine(text: string, range: SelectionRange, unit: string): Edit {
  const before = text.slice(lineStart(text, range.start), range.start);
  const space = /^[ \t]*/.exec(before)![0];
  const pair = /[({[]\s*$/.test(before);
  const prefix = '\n' + space + (pair ? unit : '');
  const suffix = pair && /^[)}\]]/.test(text.slice(range.end, range.end + 1)) ? '\n' + space : '';
  return { ...insert(text, range, prefix + suffix), range: at(range.start + prefix.length) };
}

/** Literal, non-overlapping matches in UTF-16 offsets, as used by selectionStart. */
export function matches(text: string, query: string, matchCase: boolean): readonly number[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^$()|[\]\\]/g, '\\$&'), matchCase ? 'gu' : 'giu');
  const offsets: number[] = [];
  let found: RegExpExecArray | null;
  while ((found = pattern.exec(text))) offsets.push(found.index);
  return offsets;
}

export function replaceEvery(text: string, offsets: readonly number[], length: number, value: string, limit: number): Edit | null {
  if (!offsets.length || text.length + offsets.length * (value.length - length) > limit) return null;
  let start = 0;
  const parts: string[] = [];
  for (const offset of offsets) {
    parts.push(text.slice(start, offset), value);
    start = offset + length;
  }
  return { text: parts.join('') + text.slice(start), range: at(offsets[0]!, offsets[0]! + value.length) };
}
