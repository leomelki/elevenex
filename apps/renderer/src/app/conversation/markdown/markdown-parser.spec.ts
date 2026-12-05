import { describe, expect, it } from "vitest";
import { splitArtefactReferences, taskArtefactMarkdownLink } from '@elevenex/shared';
import {
  parseInline,
  parseMarkdown,
  safeMarkdownTarget,
  safeMediaSource,
  StreamingMarkdownParser,
} from "./markdown-parser";

describe("safe Markdown rendering model", () => {
  it('recognizes durable artefact references in replies and sent user prose', () => {
    const address = { taskId: 18, id: 'bench', revision: 9, part: 'point-1-2' };
    const target = 'elevenex-artefact:18/bench@9#point-1-2';
    const link = taskArtefactMarkdownLink(address, 'Report [March]');
    expect(safeMarkdownTarget(target)).toBe('artefact');
    expect(parseInline(link)).toEqual([{ kind: 'link', artefact: true, external: false, target, children: [{ kind: 'text', text: 'Report [March]' }] }]);
    expect(splitArtefactReferences('Check ' + link)).toEqual([{ text: 'Check ' }, { label: 'Report [March]', target }]);
    for (const value of ['elevenex-artefact://other/report', 'elevenex-artefact:1/../bench', 'elevenex-artefact:1/bench@0', 'elevenex-artefact:1/bench#x%20y']) {
      expect(safeMarkdownTarget(value)).toBeNull();
    }
  });

  it("retains HTML as inert text and rejects active link schemes", () => {
    const source =
      "<img src=x onerror=alert(1)> [bad](javascript:alert) [bad](data:text/html)";
    expect(parseInline(source).every((node) => node.kind === "text")).toBe(
      true,
    );
    expect(safeMarkdownTarget("https://example.com/docs")).toBe("web");
    expect(safeMarkdownTarget("elevenex-app:79899b23-e16c-435d-9a57-22b0c5b407ce")).toBe("app");
    expect(safeMarkdownTarget("elevenex-app://other/task")).toBeNull();
    expect(safeMarkdownTarget("elevenex-terminal:79899b23-e16c-435d-9a57-22b0c5b407ce")).toBe("terminal");
    expect(safeMarkdownTarget("elevenex-terminal://other/task")).toBeNull();
    expect(safeMarkdownTarget("src/payments/retry.ts")).toBe("file");
    for (const target of [
      "javascript:alert(1)",
      "data:text/html,test",
      "//example.com",
      "https://user:password@example.com",
      "\u0000file",
    ])
      expect(safeMarkdownTarget(target)).toBeNull();
  });
  it("passes the exact file path from an angle-bracketed link to the opener", () => {
    for (const path of ["C:/Users/test/Documents/Fliks-v7.4.0-audit-2026-12-01.md", "docs/Release notes (final).md:12:3"]) {
      expect(parseInline(`[Read the audit](<${path}>)`)).toEqual([
        { kind: "link", target: path, external: false, children: [{ kind: "text", text: "Read the audit" }] },
      ]);
    }
  });
  it("classifies bracketed destinations before making them clickable", () => {
    expect(parseInline('[Docs](<https://example.com/a(b)> "Read more")')).toMatchObject([
      { kind: "link", target: "https://example.com/a(b)", external: true },
    ]);
    for (const source of ["[Run](<javascript:alert(1)>)", "[Share](<//server/share>)", "[Incomplete](<report.md)"]) {
      expect(parseInline(source)).toEqual([{ kind: "text", text: source }]);
    }
  });
  it("only resolves media compatible with the confined asset policy", () => {
    expect(safeMediaSource("/assets/report.png")).toBe("/assets/report.png");
    expect(safeMediaSource("app://elevenex/assets/report.png")).toBe(
      "app://elevenex/assets/report.png",
    );
    expect(safeMediaSource("data:image/png;base64,aGVsbG8=")).toBe(
      "data:image/png;base64,aGVsbG8=",
    );
    for (const source of [
      "https://tracker.example/pixel",
      "//example.com",
      "/\n/example.com",
      "/report\u007f.png",
      "data:image/png;base64,aGVs\nbG8=",
      "/\\example.com",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "javascript:alert(1)",
    ])
      expect(safeMediaSource(source)).toBe("");
    expect(safeMediaSource("/résumé-📷.png")).toBe("/résumé-📷.png");
  });
  it("parses nested lists, readonly tasks, callouts and tables", () => {
    const blocks = parseMarkdown(
      "> [!TIP]\n> Keep cancellation.\n\n1. Read\n   - Nested\n2. Apply\n\n- [x] Tested\n\n| Input | Delay |\n| --- | --- |\n| bad | fallback |",
    );
    expect(blocks.map((block) => block.kind)).toEqual([
      "quote",
      "list",
      "list",
      "table",
    ]);
    const list = blocks[1];
    expect(
      list?.kind === "list" &&
        list.items[0]?.blocks.some((block) => block.kind === "list"),
    ).toBe(true);
    const task = blocks[2];
    expect(task?.kind === "list" && task.items[0]?.checked).toBe(true);
  });
  it("withholds incomplete streamed embeds and leaves fenced code readable", () => {
    expect(parseMarkdown("![Report](report.png)", true)).toEqual([]);
    expect(parseMarkdown("![Report](report.png)\n", true)[0]?.kind).toBe(
      "embed",
    );
    expect(parseMarkdown("```ts\nconst value = 1;", true)).toEqual([
      {
        kind: "code",
        language: "ts",
        text: "const value = 1;",
        complete: false,
      },
    ]);
  });
});

describe("streamed Markdown", () => {
  it("matches a fresh parse at every character, including lookahead and split CRLFs", () => {
    const body = [
      "# Heading", "",
      "A paragraph with **emphasis** and [a file](src/file.ts).", "Next line", "",
      "- A list item", "", "  continued", "  - Nested", "- [ ] Next",
      "> [!TIP]", "> ![Nested media](shot.png)", "",
      "Text above", "| Header | Other |", "| --- | --- |", "| A | B |", "",
      "![First](one.png)", "![Second](two.png)", "",
      "```ts", "const value = 'safe';", "", "# still code", "```", "",
      "A final [link](https://example.com).",
    ];
    for (const newline of ["\n", "\r", "\r\n"]) {
      const source = body.join(newline);
      const parser = new StreamingMarkdownParser();
      for (let end = 0; end <= source.length; end++) {
        const partial = source.slice(0, end);
        expect(parser.parse(partial, true)).toEqual(parseMarkdown(partial, true));
      }
      expect(parser.parse(source, false)).toEqual(parseMarkdown(source));
    }
  });

  it("reuses completed blocks across appends and discards them after a correction or a restart", () => {
    const parser = new StreamingMarkdownParser();
    const first = "# Title\n\nRead [the file](file.ts).\n\nMore text\nSecond line\n";
    const initial = parser.parse(first, true);
    const appended = parser.parse(first + "and another", true);
    expect(appended[0]).toBe(initial[0]);
    expect(appended[1]).toBe(initial[1]);
    const corrected = first.replace("Title", "Other") + "![Capture](shot.png)";
    expect(parser.parse(corrected, true)).toEqual(parseMarkdown(corrected, true));
    expect(parser.parse(corrected, false)).toEqual(parseMarkdown(corrected));
    expect(parser.parse("New reply", true)).toEqual(parseMarkdown("New reply", true));
  });

  it("reuses completed blocks when prose grows while the streaming cursor is off", () => {
    const parser = new StreamingMarkdownParser();
    const first = "# Title\n\n> ![Nested media](shot.png)\n\nMore text\nSecond line\n";
    const live = parser.parse(first, true);
    const settled = parser.parse(first, false);
    expect(settled).toEqual(parseMarkdown(first));
    expect(settled[1]).not.toBe(live[1]);
    const next = first + "Another update";
    const appended = parser.parse(next, false);
    expect(appended).toEqual(parseMarkdown(next));
    expect(appended[0]).toBe(settled[0]);
    expect(appended[1]).toBe(settled[1]);
  });
});

describe("adjacent media", () => {
  it('keeps a bracketed image path between the paragraphs that surround it', () => {
    expect(parseMarkdown('Before\n![Capture](<results/Capture (1).png>)\nAfter')).toEqual([
      { kind: 'paragraph', content: [{ kind: 'text', text: 'Before' }] },
      { kind: 'embed', caption: 'Capture', path: 'results/Capture (1).png' },
      { kind: 'paragraph', content: [{ kind: 'text', text: 'After' }] },
    ]);
  });
  it("groups complete images while withholding an incomplete streamed line", () => {
    expect(
      parseMarkdown("![Before](before.png)\n![After](after.png)\n", true),
    ).toEqual([
      {
        kind: "embeds",
        items: [
          { caption: "Before", path: "before.png" },
          { caption: "After", path: "after.png" },
        ],
      },
    ]);
    expect(
      parseMarkdown("![Before](before.png)\n![After](after.png)", true),
    ).toEqual([{ kind: "embed", caption: "Before", path: "before.png" }]);
  });
});
