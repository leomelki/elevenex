//! Line differences, computed here from complete contents.
//!
//! The same code counts lines for summaries and builds the hunks a person
//! reads, so the two always agree. It differs from `git diff` on purpose:
//!
//! - Contents are compared as Git stores them. `textconv`, external diff
//!   drivers and whitespace options from the configuration are not applied.
//! - A text file marked `-diff` or `binary` in `.gitattributes`, which is
//!   common for lock files, is still shown as text.
//! - Binary means a NUL byte in the first 8000 bytes, as in Git.
//! - The algorithm is histogram; `git diff` uses Myers unless configured. Both
//!   are correct but may pair up repeated lines differently.

use bytes::Bytes;
use imara_diff::{Algorithm, Diff, InternedInput};
use serde::Serialize;
use std::{borrow::Cow, ops::Range};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Lines {
    pub added: usize,
    pub removed: usize,
}

impl std::ops::AddAssign for Lines {
    fn add_assign(&mut self, other: Self) {
        self.added += other.added;
        self.removed += other.removed;
    }
}

/// A file's contents, addressable by line.
#[derive(Clone)]
pub struct Text {
    bytes: Bytes,
    /// Where each line starts.
    starts: Vec<u32>,
}

/// One contiguous replacement of lines. Either side can be empty.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Edit {
    pub old: Range<u32>,
    pub new: Range<u32>,
}

/// Neighbouring edits with unchanged lines around them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Hunk {
    pub old: Range<u32>,
    pub new: Range<u32>,
    /// Which of [`TextDiff::edits`] it contains.
    pub edits: Range<usize>,
}

#[derive(Clone)]
pub struct TextDiff {
    pub old: Text,
    pub new: Text,
    pub edits: Vec<Edit>,
}

impl Text {
    pub fn new(bytes: Bytes) -> Self {
        let newlines = memchr::memchr_iter(b'\n', &bytes).map(|at| at as u32 + 1);
        let end = bytes.len() as u32;
        let starts = std::iter::once(0).chain(newlines).filter(|at| *at < end).collect();
        Self { bytes, starts }
    }
    pub fn bytes(&self) -> &Bytes {
        &self.bytes
    }
    /// Number of lines.
    pub fn len(&self) -> usize {
        self.starts.len()
    }
    pub fn is_empty(&self) -> bool {
        self.starts.is_empty()
    }
    /// False for a file whose last line is not terminated, which Git marks as
    /// `\ No newline at end of file`.
    pub fn ends_with_newline(&self) -> bool {
        self.bytes.last().is_none_or(|byte| *byte == b'\n')
    }
    /// One line without its ending, for display. Empty past the end.
    pub fn line(&self, at: usize) -> Cow<'_, str> {
        let line = &self.bytes[self.span(at..at + 1)];
        String::from_utf8_lossy(crate::discover::line(line))
    }
    fn span(&self, lines: Range<usize>) -> Range<usize> {
        let at = |line: usize| self.starts.get(line).map_or(self.bytes.len(), |at| *at as usize);
        at(lines.start)..at(lines.end)
    }
}

impl TextDiff {
    pub fn new(old: Bytes, new: Bytes) -> Self {
        let edits = {
            let input = InternedInput::new(old.as_ref(), new.as_ref());
            let mut diff = Diff::compute(algorithm(&input), &input);
            diff.postprocess_lines(&input);
            diff.hunks().map(|hunk| Edit { old: hunk.before, new: hunk.after }).collect()
        };
        Self { old: Text::new(old), new: Text::new(new), edits }
    }

    pub fn lines(&self) -> Lines {
        self.edits.iter().fold(Lines::default(), |mut sum, edit| {
            sum += Lines { added: edit.new.len(), removed: edit.old.len() };
            sum
        })
    }

    /// Group the edits as a patch does, with up to `context` unchanged lines
    /// around each. Edits whose context would touch share a hunk.
    pub fn hunks(&self, context: u32) -> Vec<Hunk> {
        let mut hunks: Vec<Hunk> = Vec::new();
        let (old_end, new_end) = (self.old.len() as u32, self.new.len() as u32);
        for (at, edit) in self.edits.iter().enumerate() {
            let near = |last: &&mut Hunk| {
                edit.old.start - self.edits[last.edits.end - 1].old.end <= context.saturating_mul(2)
            };
            if let Some(last) = hunks.last_mut().filter(near) {
                last.edits.end = at + 1;
                last.old.end = edit.old.end.saturating_add(context).min(old_end);
                last.new.end = edit.new.end.saturating_add(context).min(new_end);
                continue;
            }
            hunks.push(Hunk {
                old: edit.old.start.saturating_sub(context)
                    ..edit.old.end.saturating_add(context).min(old_end),
                new: edit.new.start.saturating_sub(context)
                    ..edit.new.end.saturating_add(context).min(new_end),
                edits: at..at + 1,
            });
        }
        hunks
    }

    /// The old contents with only the chosen edits made. `None` if one of them
    /// does not exist.
    pub fn apply(&self, chosen: &[usize]) -> Option<Vec<u8>> {
        let mut chosen = chosen.to_vec();
        chosen.sort_unstable();
        chosen.dedup();
        let range = |lines: &Range<u32>| lines.start as usize..lines.end as usize;
        let (mut out, mut at) = (Vec::with_capacity(self.new.bytes.len()), 0);
        for edit in chosen {
            let edit = self.edits.get(edit)?;
            out.extend_from_slice(&self.old.bytes[self.old.span(at..range(&edit.old).start)]);
            out.extend_from_slice(&self.new.bytes[self.new.span(range(&edit.new))]);
            at = edit.old.end as usize;
        }
        out.extend_from_slice(&self.old.bytes[self.old.span(at..self.old.len())]);
        Some(out)
    }
}

/// Histogram pairs up lines the way people read them. Its cost grows with the
/// number of changes times the length of the file, which for tens of thousands
/// of lines is seconds, so large files use Myers.
fn algorithm<T>(input: &InternedInput<T>) -> Algorithm {
    let lines = input.before.len() + input.after.len();
    if lines <= 20_000 { Algorithm::Histogram } else { Algorithm::Myers }
}

/// Count changed lines without keeping where they are.
///
/// `converted` compares a checked-out file with stored contents: where only
/// the file has CRLF line endings, Git would convert them (`core.autocrlf`,
/// `text`), so they do not count as changes.
pub(crate) fn count(old: &[u8], new: &[u8], converted: bool) -> Lines {
    if old == new {
        return Lines::default();
    }
    if old.is_empty() || new.is_empty() {
        let lines = |text: &[u8]| {
            memchr::memchr_iter(b'\n', text).count()
                + usize::from(!text.is_empty() && !text.ends_with(b"\n"))
        };
        return Lines { added: lines(new), removed: lines(old) };
    }
    let fold = converted && has_crlf(new) && !has_crlf(old);
    let tokens = |bytes| split(bytes, fold);
    let mut input = InternedInput::default();
    input.update_before(tokens(old));
    input.update_after(tokens(new));
    let diff = Diff::compute(algorithm(&input), &input);
    Lines { added: diff.count_additions() as usize, removed: diff.count_removals() as usize }
}

fn has_crlf(bytes: &[u8]) -> bool {
    memchr::memmem::find(bytes, b"\r\n").is_some()
}

/// Lines and whether each is terminated.
fn split(bytes: &[u8], fold: bool) -> impl Iterator<Item = (&[u8], bool)> {
    bytes.split_inclusive(|byte| *byte == b'\n').map(move |line| {
        let content = line.strip_suffix(b"\n").unwrap_or(line);
        let ended = content.len() < line.len();
        let content = if fold && ended { crate::discover::line(line) } else { content };
        (content, ended)
    })
}

/// Git's own test.
pub(crate) fn is_binary(bytes: &[u8]) -> bool {
    memchr::memchr(0, &bytes[..bytes.len().min(8000)]).is_some()
}

/// The size a Git LFS pointer stands for. The real contents are not in the
/// repository.
pub(crate) fn lfs_size(bytes: &[u8]) -> Option<u64> {
    let text = std::str::from_utf8(bytes.get(..bytes.len().min(1024))?).ok()?;
    text.strip_prefix("version https://git-lfs.github.com/spec/")?
        .lines()
        .find_map(|line| line.strip_prefix("size ")?.trim().parse().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn diff(old: &str, new: &str) -> TextDiff {
        TextDiff::new(
            Bytes::copy_from_slice(old.as_bytes()),
            Bytes::copy_from_slice(new.as_bytes()),
        )
    }
    fn numbered(range: Range<u32>) -> String {
        range.map(|n| format!("{n}\n")).collect()
    }

    #[test]
    fn groups_edits_by_their_context() {
        let old = numbered(0..100);
        let new =
            old.replace("\n10\n", "\nten\n").replace("\n15\n", "\n").replace("\n50\n", "\n50\nx\n");
        let diff = diff(&old, &new);
        assert_eq!(diff.lines(), Lines { added: 2, removed: 2 });
        let hunks = diff.hunks(3);
        assert_eq!(hunks.len(), 2);
        assert_eq!((hunks[0].old.clone(), hunks[0].new.clone()), (7..19, 7..18));
        assert_eq!((hunks[1].old.clone(), hunks[1].new.clone()), (48..54, 47..54));
        assert_eq!(diff.hunks(0).len(), 3);
        assert_eq!(diff.hunks(u32::MAX).len(), 1);
        assert_eq!(diff.new.line(10), "ten");
        assert_eq!(diff.new.line(1000), "");
    }

    #[test]
    fn applies_a_choice_of_edits() {
        let (old, new) = ("a\nb\nc\nd\ne", "A\nb\nc\nd\ne\nf\n");
        let diff = diff(old, new);
        assert_eq!(diff.edits.len(), 2);
        let apply = |chosen: &[usize]| String::from_utf8(diff.apply(chosen).unwrap()).unwrap();
        assert_eq!(apply(&[]), old);
        assert_eq!(apply(&[0]), "A\nb\nc\nd\ne");
        assert_eq!(apply(&[1]), "a\nb\nc\nd\ne\nf\n");
        assert_eq!(apply(&[1, 0, 1]), new);
        assert!(diff.apply(&[2]).is_none());
    }

    #[test]
    fn handles_empty_and_unterminated_files() {
        assert_eq!(diff("", "a\nb").lines(), Lines { added: 2, removed: 0 });
        assert_eq!(diff("a\n", "").lines(), Lines { added: 0, removed: 1 });
        assert_eq!(diff("a", "a\n").lines(), Lines { added: 1, removed: 1 });
        assert!(diff("a\n", "a\n").edits.is_empty());
        assert!(!diff("", "x").new.ends_with_newline());
        assert!(Text::new(Bytes::new()).is_empty());
    }

    #[test]
    fn counts_what_it_shows() {
        for text in ["", "\n", "a", "a\n", "a\r\nb", "\n\n", "a\n\nb\n"] {
            assert_eq!(count(b"", text.as_bytes(), false), diff("", text).lines());
            assert_eq!(count(text.as_bytes(), b"", false), diff(text, "").lines());
        }
        let old = numbered(0..500);
        let new = old.replace("7\n", "seven\n").replace("33\n", "");
        assert_eq!(count(old.as_bytes(), new.as_bytes(), false), diff(&old, &new).lines());
        assert_eq!(count(b"a", b"a\n", false), Lines { added: 1, removed: 1 });
    }

    #[test]
    fn line_endings_git_would_convert_are_no_change() {
        assert_eq!(count(b"a\nb\n", b"a\r\nB\r\n", true), Lines { added: 1, removed: 1 });
        // Stored with CRLF: Git leaves such a file alone.
        assert_eq!(count(b"a\r\nb\r\n", b"a\r\nb\r\n", true), Lines::default());
        assert_eq!(count(b"a\r\nb\r\n", b"a\nb\n", true), Lines { added: 2, removed: 2 });
        assert_eq!(count(b"a\nb\n", b"a\r\nb\r\n", false), Lines { added: 2, removed: 2 });
    }

    #[test]
    fn recognises_contents_without_lines() {
        assert!(is_binary(b"a\0b") && !is_binary("é\n".as_bytes()));
        let pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:ab\nsize 12345\n";
        assert_eq!(lfs_size(pointer), Some(12345));
        assert_eq!(lfs_size(b"version 2\nsize 1\n"), None);
    }
}
