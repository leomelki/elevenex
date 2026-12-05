export interface CodeToken {
  readonly kind:
    | "plain"
    | "keyword"
    | "string"
    | "number"
    | "function"
    | "comment";
  readonly text: string;
}

const syntaxKinds = ["keyword", "string", "number", "function", "comment"] as const;

// Named captures mark only the colored range, leaving separators such as "=" in plain text.
function capturedTokens(source: string, pattern: RegExp): CodeToken[] {
  const tokens: CodeToken[] = [];
  let offset = 0;
  for (const match of source.matchAll(pattern)) {
    const ranges = match.indices?.groups;
    const kind = syntaxKinds.find(kind => ranges?.[kind]);
    if (!kind || !ranges) continue;
    const [start, end] = ranges[kind]!;
    if (start > offset) tokens.push({ kind: "plain", text: source.slice(offset, start) });
    tokens.push({ kind, text: source.slice(start, end) });
    offset = end;
  }
  if (offset < source.length) tokens.push({ kind: "plain", text: source.slice(offset) });
  return tokens;
}

const stylesheetPattern =
  /(?<comment>\/\*[\s\S]*?(?:\*\/|$))|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<number>#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|(?<![\w-])[+-]?(?:\d*\.\d+|\d+)(?:[a-z]+|%)?)|(?<function>(?<![\w-])[a-z_-][\w-]*(?=\())|(?<keyword>[@.#][a-z_-][\w-]*|(?<![\w-])[a-z_-][\w-]*(?=\s*(?::(?!:)|\{)))/dgi;

// A diff row may start inside an open tag, with an indented attribute assignment.
const markupPattern =
  /<!--[\s\S]*?(?:-->|$)|(?:<\/?!?[a-z][\w:.-]*(?=[\s/>]|$)|^[\t ]+(?=[^\s"'<>/=]+[\t ]*=))(?:[^<>"']|"[^"]*"|'[^']*')*>?|&(?:#[\da-fx]+|[a-z][\w-]*);/gi;
const markupTagPattern =
  /(?<keyword>^<\/?!?[a-z][\w:.-]*)|=\s*(?<string>"[^"]*"|'[^']*'|[^\s"'=<>\x60]+)|(?<function>[^\s"'<>/=]+)/dgi;

function markupTokens(source: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let offset = 0;
  for (const match of source.matchAll(markupPattern)) {
    if (match.index > offset) tokens.push({ kind: "plain", text: source.slice(offset, match.index) });
    const text = match[0];
    if (text.startsWith("<!--")) tokens.push({ kind: "comment", text });
    else if (text.startsWith("&")) tokens.push({ kind: "string", text });
    else tokens.push(...capturedTokens(text, markupTagPattern));
    offset = match.index + text.length;
  }
  if (offset < source.length) tokens.push({ kind: "plain", text: source.slice(offset) });
  return tokens;
}

/** A display lexer only: never executes source, never creates HTML. */
export function codeTokens(
  source: string,
  language: string,
): readonly CodeToken[] {
  if (/^(?:html?|xml|svg)$/i.test(language)) return markupTokens(source);
  if (/^(?:css|scss|less)$/i.test(language)) return capturedTokens(source, stylesheetPattern);
  if (!/^(?:[cm]?[jt]sx?|javascript|typescript)$/i.test(language))
    return [{ kind: "plain", text: source }];
  const pattern =
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:async|await|break|case|catch|class|const|continue|default|delete|do|else|export|extends|false|finally|for|from|function|if|implements|import|in|interface|let|new|null|of|private|protected|public|readonly|return|static|super|switch|this|throw|true|try|type|typeof|undefined|var|void|while|yield)\b|\b(?:0x[\da-f]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_$][\w$]*(?=\s*\()/gi;
  const tokens: CodeToken[] = [];
  let offset = 0;
  for (const match of source.matchAll(pattern)) {
    if (match.index > offset)
      tokens.push({ kind: "plain", text: source.slice(offset, match.index) });
    const text = match[0];
    const kind: CodeToken["kind"] =
      text.startsWith("//") || text.startsWith("/*")
        ? "comment"
        : /^["'`]/.test(text)
          ? "string"
          : /^\d/.test(text)
            ? "number"
            : /^[A-Za-z_$][\w$]*$/.test(text) &&
                source
                  .slice(match.index + text.length)
                  .trimStart()
                  .startsWith("(")
              ? "function"
              : "keyword";
    tokens.push({ kind, text });
    offset = match.index + text.length;
  }
  if (offset < source.length)
    tokens.push({ kind: "plain", text: source.slice(offset) });
  return tokens;
}
