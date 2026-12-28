//! A file's differences laid out in rows, so that any window of them can be
//! produced without walking the file.
//!
//! A row is one line, or one run of unchanged lines that is folded away. The
//! layout depends only on the two contents, so a row number is a stable id.

use base::{Error, Result, clip, clip_utf16};
use git::{Hunk, Text, TextDiff};
use serde::Serialize;
use std::{borrow::Cow, fmt::Write as _, sync::Arc};

/// Unchanged lines shown around a change.
const CONTEXT: u32 = 3;
/// In UTF-16 units. Nobody reads further along a line of minified code.
const LONGEST_LINE: usize = 4000;
/// For lines unfolded on request, which have to arrive all at once.
const LONGEST_UNFOLDED: usize = 1000;
/// Of text in one window. A window ends early rather than being larger.
const WINDOW_BYTES: usize = 256 * 1024;
/// How far up a hunk's heading looks for the function it is in.
const HEADING_REACH: usize = 2000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    pub id: String,
    pub kind: LineKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_number: Option<u32>,
    pub text: String,
    /// Heading of the hunk it is in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    /// Which block of changed lines it belongs to. A commit takes or leaves a
    /// block as a whole, see [`crate::Part`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block: Option<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum LineKind {
    #[serde(rename = "context")]
    Same,
    #[serde(rename = "add")]
    Added,
    #[serde(rename = "del")]
    Removed,
}

/// Unchanged lines that are folded away.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Gap {
    pub row: usize,
    pub count: usize,
    pub placement: Placement,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Placement {
    First,
    Between,
    Last,
}

/// From which end a gap is unfolded.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Edge {
    Start,
    End,
}

#[derive(Debug, Default)]
pub struct Window {
    pub lines: Vec<Line>,
    pub gaps: Vec<Gap>,
    pub next: Option<usize>,
    /// A line was longer than what is shown of it.
    pub clipped: bool,
}

pub struct Shown {
    diff: Arc<TextDiff>,
    hunks: Vec<Hunk>,
    parts: Vec<Part>,
    rows: u32,
    /// What the rows cannot show.
    pub notes: Vec<&'static str>,
}

/// Consecutive rows of one kind, starting at these lines of either side.
struct Part {
    row: u32,
    rows: u32,
    old: u32,
    new: u32,
    hunk: u32,
    what: What,
}

#[derive(Clone, Copy, PartialEq)]
enum What {
    Gap { count: u32, placement: Placement },
    Same,
    Removed { block: usize },
    Added { block: usize },
}

impl Shown {
    pub fn new(diff: Arc<TextDiff>) -> Self {
        let mut notes = Vec::new();
        let diff = readable(diff, &mut notes);
        note_endings(&diff, &mut notes);
        let hunks = diff.hunks(CONTEXT);
        let (parts, rows) = lay_out(&diff, &hunks);
        Self { diff, hunks, parts, rows, notes }
    }

    pub fn diff(&self) -> &TextDiff {
        &self.diff
    }

    /// Rough heap size, for cache weights.
    pub fn weight(&self) -> usize {
        let lines = self.diff.old.len() + self.diff.new.len();
        let bytes = self.diff.old.bytes().len() + self.diff.new.bytes().len();
        bytes + 4 * lines + size_of::<Part>() * self.parts.len() + 1024
    }

    /// Up to `limit` rows from `offset`.
    pub fn window(&self, offset: usize, limit: usize) -> Window {
        let mut window = Window::default();
        let (mut row, mut bytes) = (offset as u32, 0);
        let end = self.rows.min(row.saturating_add(limit as u32));
        let mut at = self.parts.partition_point(|part| part.row + part.rows <= row);
        let mut heading: Option<(u32, String)> = None;
        while row < end && bytes < WINDOW_BYTES {
            let Some(part) = self.parts.get(at) else { break };
            if let What::Gap { count, placement } = part.what {
                window.gaps.push(Gap { row: row as usize, count: count as usize, placement });
            } else {
                if heading.as_ref().is_none_or(|(hunk, _)| *hunk != part.hunk) {
                    heading = Some((part.hunk, self.heading(part.hunk as usize)));
                }
                let mut line = self.line(part, row - part.row, LONGEST_LINE, &mut window.clipped);
                line.id = row.to_string();
                line.evidence = heading.as_ref().map(|(_, text)| text.clone());
                bytes += line.text.len() + 100;
                window.lines.push(line);
            }
            row += 1;
            at += usize::from(row == part.row + part.rows);
        }
        window.next = (row < self.rows).then_some(row as usize);
        window
    }

    /// Exactly `count` lines of the gap at `row`, after `skip` that are shown
    /// already.
    pub fn unfold(&self, row: usize, edge: Edge, skip: usize, count: usize) -> Result<Window> {
        let part = self.parts.partition_point(|part| part.row as usize <= row);
        let gap = part.checked_sub(1).map(|at| &self.parts[at]);
        let gap = gap.filter(|part| part.row as usize == row).and_then(|part| match part.what {
            What::Gap { count, .. } => Some((part, count as usize)),
            _ => None,
        });
        let Some((part, there)) = gap.filter(|(_, there)| skip.saturating_add(count) <= *there)
        else {
            return Err(Error::invalid("There are no such unchanged lines in this file."));
        };
        let first = match edge {
            Edge::Start => skip,
            Edge::End => there - skip - count,
        };
        let mut window = Window::default();
        for at in first..first + count {
            let mut line = self.line(part, at as u32, LONGEST_UNFOLDED, &mut window.clipped);
            line.id = format!("context:{}:{}", part.old + at as u32 + 1, part.new + at as u32 + 1);
            window.lines.push(line);
        }
        Ok(window)
    }

    /// As a patch without file names. Long lines are cut, and it ends at a
    /// line once it has more than `most` bytes.
    pub fn patch(&self, most: usize) -> String {
        let (mut patch, mut hunk, mut clipped) = (String::new(), None, false);
        for part in self.parts.iter().filter(|part| !matches!(part.what, What::Gap { .. })) {
            if hunk != Some(part.hunk) {
                hunk = Some(part.hunk);
                let _ = writeln!(patch, "{}", self.heading(part.hunk as usize));
            }
            for at in 0..part.rows {
                if patch.len() > most {
                    return patch;
                }
                let line = self.line(part, at, LONGEST_LINE, &mut clipped);
                patch.push(match line.kind {
                    LineKind::Same => ' ',
                    LineKind::Added => '+',
                    LineKind::Removed => '-',
                });
                patch.push_str(&line.text);
                patch.push('\n');
            }
        }
        patch
    }

    fn line(&self, part: &Part, at: u32, longest: usize, clipped: &mut bool) -> Line {
        let (old, new) = (part.old + at, part.new + at);
        let (kind, old, new, block) = match part.what {
            What::Removed { block } => (LineKind::Removed, Some(old), None, Some(block)),
            What::Added { block } => (LineKind::Added, None, Some(new), Some(block)),
            _ => (LineKind::Same, Some(old), Some(new), None),
        };
        let text = match (new, old) {
            (Some(new), _) => self.diff.new.line(new as usize),
            (None, Some(old)) => self.diff.old.line(old as usize),
            (None, None) => Cow::default(),
        };
        let kept = clip_utf16(&text, longest);
        *clipped |= kept.cut;
        Line {
            id: String::new(),
            kind,
            old_number: old.map(|line| line + 1),
            new_number: new.map(|line| line + 1),
            text: kept.text.to_owned(),
            evidence: None,
            block,
        }
    }

    /// `@@ -1,3 +1,4 @@ fn name()`, as in a patch.
    fn heading(&self, hunk: usize) -> String {
        let hunk = &self.hunks[hunk];
        let range = |lines: &std::ops::Range<u32>| {
            let start = lines.start + u32::from(!lines.is_empty());
            format!("{start},{}", lines.len())
        };
        let mut text = format!("@@ -{} +{} @@", range(&hunk.old), range(&hunk.new));
        let above = (0..hunk.old.start as usize).rev().take(HEADING_REACH);
        // Git's rule for languages it has no other for.
        let named = |line: &Cow<'_, str>| {
            line.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_' || c == '$')
        };
        if let Some(line) = above.map(|at| self.diff.old.line(at)).find(named) {
            text.push(' ');
            text.push_str(clip(line.trim_end(), 80).text);
        }
        text
    }
}

fn lay_out(diff: &TextDiff, hunks: &[Hunk]) -> (Vec<Part>, u32) {
    let (mut parts, mut row) = (Vec::with_capacity(diff.edits.len() * 3 + 2), 0);
    let mut push = |rows: u32, old: u32, new: u32, hunk: usize, what: What| {
        if rows > 0 {
            parts.push(Part { row, rows, old, new, hunk: hunk as u32, what });
            row += rows;
        }
    };
    let (mut old, mut new) = (0, 0);
    for (at, hunk) in hunks.iter().enumerate() {
        let count = hunk.new.start - new;
        let placement = if at == 0 { Placement::First } else { Placement::Between };
        push(u32::from(count > 0), old, new, at, What::Gap { count, placement });
        (old, new) = (hunk.old.start, hunk.new.start);
        for block in hunk.edits.clone() {
            let edit = &diff.edits[block];
            push(edit.new.start - new, old, new, at, What::Same);
            push(
                edit.old.len() as u32,
                edit.old.start,
                edit.new.start,
                at,
                What::Removed { block },
            );
            push(edit.new.len() as u32, edit.old.end, edit.new.start, at, What::Added { block });
            (old, new) = (edit.old.end, edit.new.end);
        }
        push(hunk.new.end - new, old, new, at, What::Same);
        (old, new) = (hunk.old.end, hunk.new.end);
    }
    if !hunks.is_empty() {
        let count = diff.new.len() as u32 - new;
        let what = What::Gap { count, placement: Placement::Last };
        push(u32::from(count > 0), old, new, hunks.len(), what);
    }
    (parts, row)
}

/// Text in an older encoding would show every special character as the same
/// replacement mark, and so hide differences between them. Read it as Latin-1,
/// which at least gives each byte its own character.
fn readable(diff: Arc<TextDiff>, notes: &mut Vec<&'static str>) -> Arc<TextDiff> {
    let is_utf8 = |text: &Text| std::str::from_utf8(text.bytes()).is_ok();
    if is_utf8(&diff.old) && is_utf8(&diff.new) {
        return diff;
    }
    notes.push("This file is not UTF-8. Some characters may look different here.");
    let decode = |text: &Text| match is_utf8(text) {
        true => text.clone(),
        false => {
            let decoded: String = text.bytes().iter().map(|byte| char::from(*byte)).collect();
            Text::new(decoded.into())
        }
    };
    Arc::new(TextDiff { old: decode(&diff.old), new: decode(&diff.new), edits: diff.edits.clone() })
}

/// Lines are shown without their endings, so say where those are the change.
fn note_endings(diff: &TextDiff, notes: &mut Vec<&'static str>) {
    if diff.edits.is_empty() || diff.old.is_empty() || diff.new.is_empty() {
        return;
    }
    let has_crlf = |text: &Text| text.bytes().windows(2).any(|pair| pair == b"\r\n");
    match (has_crlf(&diff.old), has_crlf(&diff.new)) {
        (true, false) => notes.push("Line endings changed from CRLF to LF."),
        (false, true) => notes.push("Line endings changed from LF to CRLF."),
        _ => {}
    }
    match (diff.old.ends_with_newline(), diff.new.ends_with_newline()) {
        (true, false) => notes.push("The last line no longer ends with a newline."),
        (false, true) => notes.push("The last line now ends with a newline."),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;

    fn shown(old: &[u8], new: &[u8]) -> Shown {
        let bytes = Bytes::copy_from_slice;
        Shown::new(Arc::new(TextDiff::new(bytes(old), bytes(new))))
    }
    fn numbered(count: usize) -> String {
        (1..=count).map(|n| format!("line {n}\n")).collect()
    }

    #[test]
    fn windows_join_up_whatever_their_size() {
        let old = numbered(300);
        let new = old
            .replace("line 10\n", "ten\n")
            .replace("line 12\n", "")
            .replace("line 200\n", "line 200\nmore\nand more\n");
        let shown = shown(old.as_bytes(), new.as_bytes());
        let whole = shown.window(0, 10_000);
        assert_eq!(whole.next, None);
        assert_eq!(
            whole.gaps.iter().map(|gap| (gap.count, gap.placement)).collect::<Vec<_>>(),
            [(6, Placement::First), (182, Placement::Between), (97, Placement::Last)]
        );
        for size in [1, 2, 7] {
            let (mut lines, mut gaps, mut at) = (Vec::new(), Vec::new(), Some(0));
            while let Some(offset) = at {
                let part = shown.window(offset, size);
                lines.extend(part.lines);
                gaps.extend(part.gaps);
                at = part.next;
            }
            assert_eq!((lines, gaps), (whole.lines.clone(), whole.gaps.clone()));
        }
        let ids: Vec<u32> = whole.lines.iter().map(|line| line.id.parse().unwrap()).collect();
        assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(whole.lines[0].evidence.as_deref(), Some("@@ -7,9 +7,8 @@ line 6"));
        let text: String = whole.lines.iter().map(|line| format!("{}\n", line.text)).collect();
        assert!(text.contains("line 10\nten\nline 11\nline 12\nline 13\n"));
        assert_eq!(shown.patch(usize::MAX).matches("@@ -").count(), 2);
    }

    #[test]
    fn unfolds_a_gap_from_both_ends() {
        let old = numbered(100);
        let new = old.replace("line 50\n", "");
        let shown = shown(old.as_bytes(), new.as_bytes());
        let last = shown.window(0, 100).gaps[1];
        let numbers = |edge, skip, count| {
            let lines = shown.unfold(last.row, edge, skip, count).unwrap().lines;
            lines.iter().map(|l| (l.old_number.unwrap(), l.new_number.unwrap())).collect::<Vec<_>>()
        };
        assert_eq!(last.count, 47);
        assert_eq!(numbers(Edge::Start, 0, 2), [(54, 53), (55, 54)]);
        assert_eq!(numbers(Edge::Start, 2, 1), [(56, 55)]);
        assert_eq!(numbers(Edge::End, 1, 2), [(98, 97), (99, 98)]);
        assert_eq!(numbers(Edge::End, 0, 47).len(), 47);
        assert!(shown.unfold(last.row, Edge::End, 40, 8).is_err());
        assert!(shown.unfold(last.row, Edge::Start, usize::MAX, 1).is_err());
        assert!(shown.unfold(1, Edge::Start, 0, 1).is_err());
    }

    #[test]
    fn tells_what_the_lines_cannot_show() {
        assert_eq!(
            shown(b"a\r\nb\r\n", b"a\nb\n").notes,
            ["Line endings changed from CRLF to LF."]
        );
        assert_eq!(shown(b"a\n", b"a").notes, ["The last line no longer ends with a newline."]);
        assert!(shown(b"", b"a").notes.is_empty());
        let latin = shown(b"caf\xe9\n", b"caf\xe8\n");
        let texts: Vec<_> = latin.window(0, 9).lines.into_iter().map(|line| line.text).collect();
        assert_eq!(texts, ["café", "cafè"]);
        assert_eq!(latin.notes.len(), 1);
        let long = shown(b"", "😀".repeat(3000).as_bytes()).window(0, 9);
        assert!(long.clipped && long.lines[0].text.encode_utf16().count() == LONGEST_LINE);
    }

    #[test]
    fn a_window_of_long_lines_ends_early() {
        let line = "x".repeat(3990) + "\n";
        let shown = shown(b"", line.repeat(300).as_bytes());
        let first = shown.window(0, 200);
        assert!(first.next.is_some_and(|next| next < 200 && next == first.lines.len()));
    }
}
