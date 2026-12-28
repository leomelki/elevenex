//! What is always watched for in the output, whether anyone looks or not.
//!
//! Only escape sequences matter here, so ordinary text is skipped at the speed
//! of a memory search.

use crate::{Act, Csi, Parser, Query};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Signal {
    /// The program waits for an answer.
    Query(Query),
    /// It named its window. Only for display: anything may print this.
    Title(Option<String>),
    /// Reported by the shell integration, with its secret.
    Shell(Mark),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mark {
    /// The prompt is complete and the shell reads a command.
    Ready,
    Started,
    Completed(i32),
    /// `exact` when the shell itself said so, not its history.
    Command {
        text: Option<String>,
        exact: bool,
    },
    Directory(Option<String>),
    /// The user turned the integration off.
    Disabled,
}

pub struct Signals {
    parser: Parser,
    found: Found,
}

struct Found {
    token: Option<String>,
    signals: Vec<(u64, Signal)>,
}

impl Signals {
    /// Without a `token`, nothing the shell reports is believed.
    pub fn new(token: Option<String>) -> Self {
        Self { parser: Parser::default(), found: Found { token, signals: Vec::new() } }
    }

    /// Signals in these bytes, each with the offset just after it.
    pub fn feed(&mut self, mut bytes: &[u8]) -> Vec<(u64, Signal)> {
        while !bytes.is_empty() {
            if self.parser.is_ground() {
                let text = memchr::memchr(0x1b, bytes).unwrap_or(bytes.len());
                self.parser.skip(text);
                bytes = &bytes[text..];
            }
            if let Some((first, rest)) = bytes.split_at_checked(1) {
                self.parser.feed(first, &mut self.found);
                bytes = rest;
            }
        }
        std::mem::take(&mut self.found.signals)
    }
}

impl Act for Found {
    fn text(&mut self, _: &[u8], _: u64) {}
    fn print(&mut self, _: char, _: u64) {}
    fn control(&mut self, _: u8, _: u64) {}
    fn escape(&mut self, _: u8, _: u8, _: u64) {}
    fn csi(&mut self, csi: &Csi, at: u64) {
        self.signals.extend(Query::from_csi(csi).map(|query| (at, Signal::Query(query))));
    }
    fn dcs(&mut self, header: &[u8], payload: &[u8], at: u64) {
        let query = Query::from_dcs(header, payload);
        self.signals.extend(query.map(|query| (at, Signal::Query(query))));
    }
    fn osc(&mut self, payload: &[u8], at: u64) {
        if let Some(title) = payload.strip_prefix(b"0;").or(payload.strip_prefix(b"2;")) {
            self.signals.push((at, Signal::Title(label(&String::from_utf8_lossy(title)))));
        } else if let (Some(rest), Some(token)) = (payload.strip_prefix(b"133;"), &self.token)
            && let Some(mark) = mark(rest, token.as_bytes())
        {
            self.signals.push((at, Signal::Shell(mark)));
        }
    }
}

/// `kind;token` or `kind;token;value`.
fn mark(payload: &[u8], token: &[u8]) -> Option<Mark> {
    let (kind, rest) = payload.split_first()?;
    let rest = rest.strip_prefix(b";")?.strip_prefix(token)?;
    let value = match rest.split_first() {
        None => None,
        Some((b';', value)) => Some(value),
        Some(_) => return None,
    };
    Some(match (kind, value) {
        (b'B', None) => Mark::Ready,
        (b'C', None) => Mark::Started,
        (b'X', None) => Mark::Disabled,
        (b'D', Some(code)) => Mark::Completed(std::str::from_utf8(code).ok()?.parse().ok()?),
        (b'E' | b'H', Some(text)) => {
            Mark::Command { text: unescape(text, 4096), exact: *kind == b'E' }
        }
        (b'P', Some(path)) => {
            let plain = |path: &String| !path.contains(char::is_control);
            Mark::Directory(unescape(path, 8192).filter(plain))
        }
        _ => return None,
    })
}

/// Undo the escaping of our own scripts: `\\` and `\xNN`. `None` if there is
/// nothing to show, or something that no script of ours sends.
fn unescape(raw: &[u8], limit: usize) -> Option<String> {
    let mut bytes = Vec::with_capacity(raw.len());
    let mut rest = raw;
    while let Some((byte, after)) = rest.split_first() {
        rest = after;
        match byte {
            b'\\' => match after {
                [b'\\', after @ ..] => {
                    bytes.push(b'\\');
                    rest = after;
                }
                [b'x', high, low, after @ ..] => {
                    let digits = [*high, *low];
                    bytes.push(u8::from_str_radix(std::str::from_utf8(&digits).ok()?, 16).ok()?);
                    rest = after;
                }
                _ => return None,
            },
            b';' => return None,
            _ => bytes.push(*byte),
        }
    }
    let text = String::from_utf8(bytes).ok()?;
    let odd = |c: char| c.is_control() && c != '\n' && c != '\t';
    (text.len() <= limit && !text.trim().is_empty() && !text.contains(odd)).then_some(text)
}

/// Make a title safe and steady enough to sit in a tab: one line, no direction
/// tricks, and without the leading symbol that many programs animate.
pub fn label(raw: &str) -> Option<String> {
    let hidden = |c: char| {
        c.is_control()
            || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{fffd}')
    };
    let words: Vec<_> = raw
        .split(|c: char| hidden(c) || c.is_whitespace())
        .filter(|word| !word.is_empty())
        .collect();
    let line = words.join(" ");
    let line =
        line.trim_start_matches(|c: char| c == ' ' || (!c.is_ascii() && !c.is_alphanumeric()));
    let text: String = line.chars().take(120).collect();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0f-1e";

    fn read(output: &str) -> Vec<Signal> {
        let signals = |pieces: &mut dyn Iterator<Item = &[u8]>| {
            let mut signals = Signals::new(Some(TOKEN.into()));
            pieces.flat_map(|piece| signals.feed(piece)).collect::<Vec<_>>()
        };
        let whole = signals(&mut std::iter::once(output.as_bytes()));
        assert_eq!(signals(&mut output.as_bytes().chunks(1)), whole, "split anywhere");
        whole.into_iter().map(|(_, signal)| signal).collect()
    }

    #[test]
    fn finds_what_matters_between_text() {
        let output = format!(
            "$ \x1b]133;E;{TOKEN};a\\x3bb \\\\ \\x0ac\x07\x1b]133;C;{TOKEN}\x1b\\日\x1b[31mtext\x1b[6n\x1b]0; my  title\x07\
             \x1b[?2004$p\x1b[c\x1bP$qm\x1b\\\x1b]133;D;{TOKEN};-7\x07\x1b]133;P;{TOKEN};/tmp\x07\x1b]133;B;{TOKEN}\x07"
        );
        assert_eq!(
            read(&output),
            [
                Signal::Shell(Mark::Command { text: Some("a;b \\ \nc".into()), exact: true }),
                Signal::Shell(Mark::Started),
                Signal::Query(Query::Cursor { private: false }),
                Signal::Title(Some("my title".into())),
                Signal::Query(Query::Mode { private: true, mode: 2004 }),
                Signal::Query(Query::Attributes),
                Signal::Query(Query::Setting(*b"m\0")),
                Signal::Shell(Mark::Completed(-7)),
                Signal::Shell(Mark::Directory(Some("/tmp".into()))),
                Signal::Shell(Mark::Ready),
            ]
        );
    }

    #[test]
    fn believes_only_the_shell_it_started() {
        for foreign in [
            "\x1b]133;C\x07",
            "\x1b]133;C;other\x07",
            "\x1b]133;C;0f-1e2\x07",
            "\x1b]133;D;0f-1e;x\x07",
            "\x1b]133;D;0f-1e\x07",
            "133;C;0f-1e\x07",
        ] {
            assert_eq!(read(foreign), [], "{foreign:?}");
        }
        let mut signals = Signals::new(None);
        assert!(signals.feed(b"\x1b]133;C;\x07").is_empty());
        for bad in ["a;b", "\\q", "\\x1", "\\x1b[2J", " "] {
            let read = read(&format!("\x1b]133;E;{TOKEN};{bad}\x07"));
            assert_eq!(read, [Signal::Shell(Mark::Command { text: None, exact: true })], "{bad:?}");
        }
    }

    #[test]
    fn titles_are_plain_and_do_not_flicker() {
        assert_eq!(label("⠋ Claude Code").as_deref(), Some("Claude Code"));
        assert_eq!(label("✳ Claude Code"), label("⠙ Claude Code"));
        assert_eq!(label("~/work (main)").as_deref(), Some("~/work (main)"));
        assert_eq!(label("日本 \u{202e}x\u{7}y").as_deref(), Some("日本 x y"));
        assert_eq!((label(""), label(" \t⠋ ")), (None, None));
        assert_eq!(label(&"é".repeat(500)).unwrap().chars().count(), 120);
    }
}
