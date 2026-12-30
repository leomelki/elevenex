//! What an app printed, without its colours and within bounds.

use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::Notify;

/// Kept of a running app, and of one that has ended.
const KEEP: usize = 256 * 1024;
pub(crate) const KEEP_ENDED: usize = 32 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Printed {
    pub text: String,
    /// Where to read on.
    pub next: u64,
    /// More of it is there already.
    pub more: bool,
    /// Something before this was not kept.
    pub gap: bool,
}

#[derive(Default)]
pub(crate) struct Output(Mutex<State>, Notify);

#[derive(Default)]
struct State {
    text: String,
    /// How much was printed before `text`.
    before: u64,
    /// The start of a character whose rest has not come yet.
    cut: Vec<u8>,
    escape: Escape,
    /// A carriage return that may belong to a line break.
    returned: bool,
}

/// Inside of what is meant for a terminal.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Escape {
    #[default]
    No,
    Began,
    /// `ESC [ … letter`
    Control,
    /// `ESC ] … BEL` or `ESC \`
    Words,
    WordsEnding,
}

impl Output {
    pub fn push(&self, bytes: &[u8]) {
        let mut state = self.0.lock();
        let mut all = std::mem::take(&mut state.cut);
        all.extend_from_slice(bytes);
        state.cut = all.split_off(all.len() - unfinished(&all));
        for c in String::from_utf8_lossy(&all).chars() {
            state.print(c);
        }
        let excess = state.text.len().saturating_sub(KEEP);
        if excess > KEEP / 4 {
            let cut = state.text.ceil_char_boundary(excess);
            state.text.drain(..cut);
            state.before += cut as u64;
        }
        drop(state);
        self.1.notify_waiters();
    }
    /// Returns once more than `cursor` was printed.
    pub async fn until_past(&self, cursor: u64) {
        loop {
            // Listens before it looks, so nothing is missed in between.
            let news = self.1.notified();
            {
                let state = self.0.lock();
                if state.before + state.text.len() as u64 > cursor {
                    return;
                }
            }
            news.await;
        }
    }

    /// After `cursor`, or the end of it. At most `limit` bytes.
    pub fn read(&self, cursor: Option<u64>, limit: usize) -> Printed {
        let state = self.0.lock();
        page(&state.text, state.before, cursor, limit)
    }
    /// What is kept once the app has ended, and how much there was before it.
    pub fn tail(&self) -> (String, u64) {
        let state = self.0.lock();
        let cut = state.text.ceil_char_boundary(state.text.len().saturating_sub(KEEP_ENDED));
        (state.text[cut..].to_owned(), state.before + cut as u64)
    }
}

/// Bytes at the end that may be the start of a character.
fn unfinished(bytes: &[u8]) -> usize {
    let last = bytes.len().saturating_sub(3);
    let start = bytes[last..].iter().rposition(|byte| byte & 0b1100_0000 == 0b1100_0000);
    start.map_or(0, |at| {
        let rest = &bytes[last + at..];
        let open = std::str::from_utf8(rest).is_err_and(|error| error.error_len().is_none());
        if open { rest.len() } else { 0 }
    })
}

pub(crate) fn page(text: &str, before: u64, cursor: Option<u64>, limit: usize) -> Printed {
    let end = before + text.len() as u64;
    let start = match cursor {
        Some(cursor) => usize::try_from(cursor.clamp(before, end) - before).unwrap_or(0),
        None => text.len().saturating_sub(limit),
    };
    let start = text.ceil_char_boundary(start);
    let stop = text.floor_char_boundary(start.saturating_add(limit).min(text.len()));
    Printed {
        text: text[start..stop].to_owned(),
        next: before + stop as u64,
        more: stop < text.len(),
        gap: cursor.map_or(before + start as u64 > 0, |cursor| cursor < before),
    }
}

impl State {
    fn print(&mut self, c: char) {
        self.escape = match (self.escape, c) {
            (Escape::No, '\x1b') => Escape::Began,
            (Escape::No, _) => {
                match c {
                    '\r' => {
                        if std::mem::replace(&mut self.returned, true) {
                            self.text.push('\n');
                        }
                        return;
                    }
                    // A line that was drawn over is a line of its own here.
                    _ if std::mem::take(&mut self.returned) && c != '\n' => self.text.push('\n'),
                    _ => {}
                }
                if c == '\n' || c == '\t' || !c.is_control() {
                    self.text.push(c);
                }
                return;
            }
            (Escape::Began, '[') => Escape::Control,
            (Escape::Began, ']') => Escape::Words,
            (Escape::Began, ' '..='/') => Escape::Began,
            (Escape::Control, '@'..='~') | (Escape::Began | Escape::WordsEnding, _) => Escape::No,
            (Escape::Control, _) => Escape::Control,
            (Escape::Words, '\x07') => Escape::No,
            (Escape::Words, '\x1b') => Escape::WordsEnding,
            (Escape::Words, _) => Escape::Words,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_words_and_drops_what_is_for_terminals() {
        let output = Output::default();
        let bytes = "\x1b[1;32mréady\x1b[0m\r\n\x1b]0;title\x07 10%\r 20%\r\nend".as_bytes();
        for byte in bytes {
            output.push(&[*byte]);
        }
        assert_eq!(output.read(None, 1000).text, "réady\n 10%\n 20%\nend");
        output.push(b"\xff\xfe!");
        assert!(output.read(None, 1000).text.ends_with("end\u{fffd}\u{fffd}!"));
    }

    #[test]
    fn reads_on_where_it_stopped() {
        let output = Output::default();
        output.push(b"one\ntwo\n");
        let first = output.read(Some(0), 4);
        assert_eq!((&*first.text, first.next, first.more, first.gap), ("one\n", 4, true, false));
        let second = output.read(Some(first.next), 100);
        assert_eq!((&*second.text, second.more), ("two\n", false));
        assert_eq!(output.read(Some(second.next), 100).text, "");
        output.push(&vec![b'x'; 2 * KEEP]);
        let late = output.read(Some(second.next), 10);
        assert!(late.gap && late.more);
        let (tail, before) = output.tail();
        assert_eq!(tail.len(), KEEP_ENDED);
        assert_eq!(before + tail.len() as u64, 8 + 2 * KEEP as u64);
        let end = page(&tail, before, None, 5);
        assert_eq!((&*end.text, end.next, end.gap), ("xxxxx", 8 + 2 * KEEP as u64, true));
    }
}
