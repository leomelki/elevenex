export const documentStyle = `/* A snapshot of Elevenex's document palette. Author styles override this layer. */
@layer elevenex-document {
  :root {
    color-scheme: light dark;
    --ink: light-dark(#0e1621, #e6ebf1);
    --muted: light-dark(#556271, #93a0ae);
    --paper: light-dark(#fff, #10151b);
    --well: light-dark(#eef1f5, #171d25);
    --line: light-dark(#dce2e8, #222a34);
    --accent: light-dark(#08716a, #3fd2c3);
    background: var(--paper);
    color: var(--ink);
    font: 1rem/1.55 system-ui, sans-serif;
  }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] { color-scheme: dark; }
  *, *::before, *::after { box-sizing: border-box; }
  body {
    margin: 0 auto;
    max-width: 76ch;
    padding: clamp(1rem, 5vw, 3rem);
    overflow-wrap: anywhere;
    accent-color: var(--accent);
  }
  h1, h2, h3 { line-height: 1.16; text-wrap: balance; }
  h1 { margin: 0 0 .6em; font-size: clamp(1.65rem, 5vw, 2.6rem); letter-spacing: -.035em; }
  h2 { margin: 1.5em 0 .5em; font-size: 1.3rem; }
  h3 { margin-bottom: .35em; font-size: 1.06rem; }
  p, figure, pre, blockquote, details { margin: .8em 0; }
  figcaption, caption, small { color: var(--muted); }
  figure { margin-inline: 0; }
  figcaption, caption { margin-block: .5em; font-size: .9rem; }
  svg, video, canvas, img { max-width: 100%; }
  img, video { height: auto; }
  a { color: var(--accent); text-underline-offset: .15em; }
  blockquote { margin-inline: 0; padding-inline-start: 1em; border-inline-start: .2em solid var(--accent); }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  caption, th, td { text-align: start; }
  th, td { padding: .5em; border-bottom: 1px solid var(--line); vertical-align: top; }
  pre { background: var(--well); border-radius: .45rem; padding: 1em; overflow: auto; }
  code, output { font-variant-numeric: tabular-nums; }
  input, select, button { max-width: 100%; font: inherit; }
  select, button {
    min-height: 2rem;
    padding: .18em .6em;
    border: 1px solid var(--muted);
    border-radius: .4rem;
    color: var(--ink);
    background: var(--paper);
  }
  details { border-block-start: 1px solid var(--line); }
  summary { padding-block: .6em; color: var(--accent); }
  summary, button { cursor: pointer; }
  .result {
    display: block;
    margin-block: .2em;
    color: var(--accent);
    font-size: clamp(1.75rem, 6vw, 2.8rem);
    font-weight: 650;
    line-height: 1.15;
    letter-spacing: -.035em;
  }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  @media print {
    :root { color-scheme: light; }
    body { max-width: none; padding: 0; }
    h2, h3, figcaption { break-after: avoid; }
  }
}
`;
