//! Reading patches: our own, kept from an earlier turn, and those agents
//! report about their edits.

use crate::{Line, LineKind};
use base::clip_utf16;
use git::Lines;

const LONGEST_LINE: usize = 4000;
const LONGEST_HEADING: usize = 300;

/// The changed and surrounding lines of a patch for one file. Whatever comes
/// before the first `@@` is skipped, and lines have numbers only where the
/// patch says so.
///
/// Ids are `<hunk>:<line>`, which lets a reader see where a hunk begins.
pub fn lines(patch: &str) -> impl Iterator<Item = Line> {
    let mut hunk: Option<Hunk> = None;
    let mut hunks = 0;
    patch.split('\n').filter_map(move |row| {
        if row.starts_with("@@") {
            hunk = Some(Hunk::parse(row, hunks));
            hunks += 1;
            return None;
        }
        hunk.as_mut()?.line(row)
    })
}

pub fn count(patch: &str) -> Lines {
    lines(patch).fold(Lines::default(), |mut sum, line| {
        sum.added += usize::from(line.kind == LineKind::Added);
        sum.removed += usize::from(line.kind == LineKind::Removed);
        sum
    })
}

/// A patch of a file that is entirely new or gone.
pub fn whole(text: &str, kind: LineKind) -> String {
    let sign = if kind == LineKind::Removed { '-' } else { '+' };
    let rows = text.strip_suffix('\n').unwrap_or(text);
    if text.is_empty() {
        return String::new();
    }
    let count = rows.split('\n').count();
    let head = match kind {
        LineKind::Removed => format!("@@ -1,{count} +0,0 @@"),
        _ => format!("@@ -0,0 +1,{count} @@"),
    };
    rows.split('\n').fold(head, |mut patch, row| {
        patch.push('\n');
        patch.push(sign);
        patch.push_str(row);
        patch
    })
}

struct Hunk {
    index: usize,
    heading: String,
    /// Number of the next line on either side.
    next: Option<(u32, u32)>,
    /// Lines to come on either side, if the heading said so.
    left: Option<(u32, u32)>,
    seen: usize,
}

impl Hunk {
    /// `@@ -1,3 +1,4 @@ heading`. Some agents leave the numbers out.
    fn parse(row: &str, index: usize) -> Self {
        let range = |text: &str, sign: char| {
            let (start, count) = text.strip_prefix(sign)?.split_once(',').map_or_else(
                || (text.strip_prefix(sign).unwrap_or_default(), "1"),
                |(start, count)| (start, count),
            );
            Some((start.parse::<u32>().ok()?, count.parse::<u32>().ok()?))
        };
        let mut words = row.split(' ').skip(1);
        let old = words.next().and_then(|text| range(text, '-'));
        let new = words.next().and_then(|text| range(text, '+'));
        let numbers = old.zip(new);
        let heading = clip_utf16(row.trim_end(), LONGEST_HEADING).text;
        Self {
            index,
            heading: if heading.trim_matches(['@', ' ']).is_empty() { "" } else { heading }.into(),
            next: numbers.map(|(old, new)| (old.0, new.0)),
            left: numbers.map(|(old, new)| (old.1, new.1)),
            seen: 0,
        }
    }

    fn line(&mut self, row: &str) -> Option<Line> {
        if self.left == Some((0, 0)) {
            return None;
        }
        let (kind, text) = match row.as_bytes().first() {
            Some(b' ') => (LineKind::Same, &row[1..]),
            Some(b'+') => (LineKind::Added, &row[1..]),
            Some(b'-') => (LineKind::Removed, &row[1..]),
            // An editor or a model removed the space of an empty line.
            None if self.left.is_some() => (LineKind::Same, row),
            // `\ No newline at end of file`, or the end of the patch.
            _ => return None,
        };
        let (old, new) = (kind != LineKind::Added, kind != LineKind::Removed);
        let step = |(a, b): &mut (u32, u32), by: fn(u32, u32) -> u32| {
            *a = if old { by(*a, 1) } else { *a };
            *b = if new { by(*b, 1) } else { *b };
        };
        let at = self.next;
        self.next.iter_mut().for_each(|next| step(next, u32::saturating_add));
        self.left.iter_mut().for_each(|left| step(left, u32::saturating_sub));
        let id = format!("{}:{}", self.index, self.seen);
        self.seen += 1;
        Some(Line {
            id,
            kind,
            old_number: at.filter(|_| old).map(|(line, _)| line),
            new_number: at.filter(|_| new).map(|(_, line)| line),
            text: clip_utf16(text.strip_suffix('\r').unwrap_or(text), LONGEST_LINE).text.into(),
            evidence: (!self.heading.is_empty()).then(|| self.heading.clone()),
            block: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn short(patch: &str) -> Vec<String> {
        let number = |n: Option<u32>| n.map_or("_".into(), |n| n.to_string());
        let show = |line: Line| {
            let (old, new) = (number(line.old_number), number(line.new_number));
            format!("{} {old} {new} {:?} {}", line.id, line.kind, line.text)
        };
        lines(patch).map(show).collect()
    }

    #[test]
    fn numbers_lines_and_ignores_what_is_not_content() {
        let patch = "--- a/x\n+++ b/x\n@@ -3,3 +3,3 @@ fn a()\n same\r\n--- old\n+@@ new\n\n@@ -9 +9 @@\n-x\n+y\n\\ No newline at end of file\n--- a/other\n";
        assert_eq!(
            short(patch),
            [
                "0:0 3 3 Same same",
                "0:1 4 _ Removed -- old",
                "0:2 _ 4 Added @@ new",
                "0:3 5 5 Same ",
                "1:0 9 _ Removed x",
                "1:1 _ 9 Added y",
            ]
        );
        assert_eq!(count(patch), Lines { added: 2, removed: 2 });
        assert_eq!(lines(patch).next().unwrap().evidence.unwrap(), "@@ -3,3 +3,3 @@ fn a()");
    }

    #[test]
    fn reads_patches_without_numbers() {
        assert_eq!(
            short("@@\n a\n-b\n+c\n"),
            ["0:0 _ _ Same a", "0:1 _ _ Removed b", "0:2 _ _ Added c"]
        );
        assert_eq!(lines("@@ fn x\n+c").next().unwrap().evidence.unwrap(), "@@ fn x");
        assert!(short("no patch\n-at all").is_empty());
    }

    #[test]
    fn writes_whole_files() {
        assert_eq!(short(&whole("a\n\nb\n", LineKind::Added)).len(), 3);
        assert_eq!(short(&whole("a", LineKind::Removed)), ["0:0 1 _ Removed a"]);
        assert_eq!(whole("", LineKind::Added), "");
    }
}
