//! A screen as plain text, for agents.
//!
//! Text is read from the screen rather than from the raw output, so a progress
//! bar appears once in its latest state, and a line the console redrew or
//! broke at the window's edge reads as it was meant.

use super::{buffer::Buffer, row::Row, screen::Screen};
use serde::Serialize;
use std::{fmt, ops::Range, str::FromStr};

/// How far a reader has got: every change up to `after` was seen, and `skip`
/// bytes of what changed next.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Position {
    pub after: u64,
    pub skip: usize,
}

/// `after.skip`, for a reader that keeps it as text.
impl fmt::Display for Position {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}", self.after, self.skip)
    }
}
impl FromStr for Position {
    type Err = base::Error;
    fn from_str(text: &str) -> base::Result<Self> {
        let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
        text.split_once('.')
            .filter(|(after, skip)| digits(after) && digits(skip))
            .and_then(|(after, skip)| {
                Some(Self { after: after.parse().ok()?, skip: skip.parse().ok()? })
            })
            .ok_or_else(|| {
                base::Error::invalid(
                    "Invalid position. Use one that was returned for this terminal.",
                )
            })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Text {
    pub text: String,
    pub next: Position,
    /// The page was full; read on from `next` for the rest.
    pub more: bool,
    /// Something that changed since the position is gone: it scrolled out of
    /// what is kept, or the screen was reset.
    pub gap: bool,
}

/// What a person looking at the terminal sees.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub text: String,
    pub rows: usize,
    pub cols: usize,
    pub cursor_row: usize,
    pub cursor_col: usize,
    /// A full-screen program is running.
    pub alternate: bool,
}

/// A line as it was written: rows that only wrapped belong together.
struct Line {
    rows: Range<usize>,
    stamp: u64,
}

impl Line {
    fn is_blank(&self, buffer: &Buffer) -> bool {
        buffer.lines.range(self.rows.clone()).all(is_blank)
    }
}

impl Screen {
    /// Lines that changed since `from`, in at most `limit` bytes. A changed line
    /// is returned whole, even if its start was seen before.
    ///
    /// They come in the order they have on screen. If there are too many, the
    /// ones that changed first are returned first: reading on from there never
    /// skips or repeats one, however the program goes back and forth.
    pub fn changed(&self, from: Position, limit: usize) -> Text {
        let buffer = self.active();
        let mut lines = lines(buffer);
        lines.retain(|line| line.stamp > from.after);
        while lines.last().is_some_and(|line| line.is_blank(buffer)) {
            lines.pop();
        }
        lines.sort_by_key(|line| line.stamp);
        let mut page: Vec<(usize, String)> = Vec::new();
        let mut room = limit;
        let mut next = None;
        let mut changes = lines.chunk_by(|a, b| a.stamp == b.stamp).peekable();
        while let Some(changed) = changes.next() {
            let text: Vec<_> = changed.iter().map(|line| self.line_text(line)).collect();
            let mut text = text.join("\n");
            let before = changed[0].stamp - 1;
            let mut skip = 0;
            if before == from.after {
                skip = text.floor_char_boundary(from.skip);
                text.drain(..skip);
            }
            let line_end = usize::from(changes.peek().is_some());
            if text.len() + line_end > room {
                if page.is_empty() {
                    // It does not even fit a page of its own.
                    let cut = text.floor_char_boundary(room.max(4));
                    text.truncate(cut);
                    page.push((0, text));
                    skip += cut;
                } else if let Some((_, last)) = page.iter_mut().max_by_key(|(row, _)| *row) {
                    last.push('\n');
                }
                next = Some(Position { after: before, skip });
                break;
            }
            room -= text.len() + line_end;
            page.push((changed[0].rows.start, text));
        }
        page.sort_unstable_by_key(|(row, _)| *row);
        let text: Vec<_> = page.into_iter().map(|(_, text)| text).collect();
        Text {
            text: text.join("\n"),
            next: next.unwrap_or(Position { after: self.at(), skip: 0 }),
            more: next.is_some(),
            gap: buffer.lost > from.after,
        }
    }
    /// Whether there is any text that changed after `after`.
    pub fn has_news(&self, after: u64) -> bool {
        self.active().lines.iter().rev().any(|row| row.stamp > after && !is_blank(row))
    }

    /// The last lines that changed after `after`, in at most `limit` bytes.
    pub fn tail(&self, after: u64, count: usize, limit: usize) -> String {
        let buffer = self.active();
        let mut lines = lines(buffer);
        lines.retain(|line| after == 0 || line.stamp > after);
        let mut last = Vec::new();
        let mut bytes = 0;
        for line in lines.iter().rev().skip_while(|line| line.is_blank(buffer)).take(count) {
            let text = self.line_text(line);
            bytes += text.len() + 1;
            last.push(text);
            if bytes > limit {
                break;
            }
        }
        last.reverse();
        let text = last.join("\n");
        text[text.ceil_char_boundary(text.len().saturating_sub(limit))..].to_owned()
    }

    /// Text that has not changed after this offset cannot be seen without
    /// scrolling back or leaving a full-screen program.
    pub fn out_of_sight(&self) -> u64 {
        let hidden = if self.on_alternate { usize::MAX } else { self.normal.top() };
        let hidden = self.normal.lines.iter().take(hidden).map(|row| row.stamp);
        hidden.max().unwrap_or(0).max(self.normal.lost)
    }

    pub fn view(&self, limit: usize) -> View {
        let buffer = self.active();
        let rows: Vec<_> = (0..buffer.rows).map(|y| self.row_text(buffer.row(y))).collect();
        let text = rows.join("\n");
        let text = text.trim_end();
        View {
            text: text[..text.floor_char_boundary(limit)].to_owned(),
            rows: buffer.rows,
            cols: buffer.columns,
            cursor_row: buffer.y + 1,
            cursor_col: buffer.x.min(buffer.columns - 1) + 1,
            alternate: self.on_alternate,
        }
    }

    /// Whether the output stops where a question or a full-screen program would:
    /// behind text on the cursor's own row.
    pub fn is_unfinished(&self) -> bool {
        let buffer = self.active();
        let cells = buffer.row(buffer.y).cells();
        let before = &cells[..buffer.x.min(cells.len())];
        self.on_alternate
            || before.iter().any(|cell| !cell.is_empty() && cell.glyph != u32::from(' '))
    }

    fn line_text(&self, line: &Line) -> String {
        let mut text = String::new();
        for row in self.active().lines.range(line.rows.clone()) {
            text.push_str(&self.row_text(row));
        }
        text.truncate(text.trim_end().len());
        text
    }
    fn row_text(&self, row: &Row) -> String {
        let cells = row.cells();
        let used = cells.iter().rposition(|cell| !cell.is_empty()).map_or(0, |last| last + 1);
        let mut text = String::with_capacity(used);
        for cell in &cells[..used] {
            match (u8::try_from(cell.glyph), cell.width()) {
                (Ok(0), 0) => {}
                (Ok(0), _) => text.push(' '),
                (Ok(ascii @ 0x20..=0x7e), _) => text.push(ascii.into()),
                _ => text.push_str(&self.glyph_text(cell.glyph)),
            }
        }
        text
    }
}

fn lines(buffer: &Buffer) -> Vec<Line> {
    let mut lines: Vec<Line> = Vec::with_capacity(buffer.lines.len());
    for (index, row) in buffer.lines.iter().enumerate() {
        match lines.last_mut().filter(|_| row.wrapped) {
            Some(line) => {
                line.rows.end = index + 1;
                line.stamp = line.stamp.max(row.stamp);
            }
            None => lines.push(Line { rows: index..index + 1, stamp: row.stamp }),
        }
    }
    lines
}
fn is_blank(row: &Row) -> bool {
    row.cells().iter().all(|cell| cell.is_empty() || cell.glyph == u32::from(' '))
}
