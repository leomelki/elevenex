//! Splits a terminal's byte stream into text, controls and escape sequences.
//!
//! The state machine is the well-known DEC one, with the same tolerances as
//! xterm.js: both ends must agree on where a malformed sequence stops.

/// Longer strings (images, clipboard contents) are consumed but not delivered.
const STRING_LIMIT: usize = 64 * 1024;

/// What the stream asks for. `at` is the absolute offset just after the bytes
/// that caused the call.
pub trait Act {
    /// Signal detection can skip straight to ESC between sequences.
    const ESCAPES_ONLY: bool = false;

    /// A run of printable ASCII.
    fn text(&mut self, run: &[u8], at: u64);
    fn print(&mut self, c: char, at: u64);
    fn control(&mut self, byte: u8, at: u64);
    /// `intermediate` is 0 when there was none.
    fn escape(&mut self, intermediate: u8, last: u8, at: u64);
    fn csi(&mut self, csi: &Csi, at: u64);
    fn osc(&mut self, payload: &[u8], at: u64);
    /// `header` holds the prefix, intermediates and final byte.
    fn dcs(&mut self, header: &[u8], payload: &[u8], at: u64);
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum State {
    #[default]
    Ground,
    Escape,
    EscapeIntermediate,
    CsiEntry,
    CsiParam,
    CsiIntermediate,
    CsiIgnore,
    Osc,
    DcsEntry,
    DcsParam,
    DcsIntermediate,
    DcsIgnore,
    DcsPayload,
    /// SOS, PM and APC. Nothing we show uses them.
    Ignored,
}

#[derive(Clone, Copy, Debug, Default)]
struct Param {
    value: i32,
    subs: (u8, u8),
}

/// A control sequence: `CSI prefix params intermediate last`.
#[derive(Clone, Debug, Default)]
pub struct Csi {
    pub prefix: u8,
    pub intermediate: u8,
    pub last: u8,
    params: [Param; 32],
    len: usize,
    subs: [i32; 32],
    subs_len: usize,
    /// The number being read, if its digits are still accepted.
    open: Open,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Open {
    #[default]
    Param,
    Sub,
    /// Past a limit: digits are dropped.
    Full,
}

impl Csi {
    pub fn len(&self) -> usize {
        self.len
    }
    /// Missing parameters read as 0.
    pub fn get(&self, index: usize) -> i32 {
        self.params[..self.len].get(index).map_or(0, |param| param.value)
    }
    /// A count or a one-based position: 0 and missing both mean 1.
    pub fn count(&self, index: usize) -> usize {
        usize::try_from(self.get(index)).unwrap_or(1).max(1)
    }
    /// Colon-separated values attached to a parameter. An empty one is -1.
    pub fn subs(&self, index: usize) -> &[i32] {
        let (from, to) = self.params[..self.len].get(index).map_or((0, 0), |param| param.subs);
        &self.subs[usize::from(from)..usize::from(to)]
    }

    fn clear(&mut self) {
        *self = Self { len: 1, ..Self::default() };
    }
    fn byte(&mut self, byte: u8) {
        match byte {
            b';' if self.len == self.params.len() => self.open = Open::Full,
            b';' => {
                let at = self.subs_len as u8;
                self.params[self.len] = Param { value: 0, subs: (at, at) };
                self.len += 1;
                self.open = Open::Param;
            }
            b':' if self.open == Open::Full || self.subs_len == self.subs.len() => {
                self.open = Open::Full;
            }
            b':' => {
                self.subs[self.subs_len] = -1;
                self.subs_len += 1;
                self.params[self.len - 1].subs.1 += 1;
                self.open = Open::Sub;
            }
            digit => {
                let value = match self.open {
                    Open::Param => &mut self.params[self.len - 1].value,
                    Open::Sub => &mut self.subs[self.subs_len - 1],
                    Open::Full => return,
                };
                *value = (*value).max(0).saturating_mul(10).saturating_add(i32::from(digit - b'0'));
            }
        }
    }
}

#[derive(Default)]
pub struct Parser {
    state: State,
    /// Bytes consumed so far.
    at: u64,
    /// Where the unfinished sequence or character started.
    begun: u64,
    csi: Csi,
    header: Vec<u8>,
    string: Vec<u8>,
    too_long: bool,
    /// The start of a character split between two reads.
    partial: Vec<u8>,
}

impl Parser {
    pub fn at(&self) -> u64 {
        self.at
    }
    /// Everything before this offset has taken effect; what follows it up to
    /// [`Self::at`] is an unfinished sequence.
    pub fn settled(&self) -> u64 {
        if self.is_ground() { self.at } else { self.begun }
    }
    /// Between sequences, where only an escape can change more than text.
    fn is_ground(&self) -> bool {
        self.state == State::Ground && self.partial.is_empty()
    }
    pub fn feed<A: Act>(&mut self, bytes: &[u8], act: &mut A) {
        let mut rest = bytes;
        while let Some(&byte) = rest.first() {
            if self.is_ground() {
                let end = if A::ESCAPES_ONLY {
                    memchr::memchr(0x1b, rest)
                } else {
                    rest.iter().position(|b| !matches!(b, 0x20..=0x7e))
                };
                let run = end.unwrap_or(rest.len());
                if run > 0 {
                    self.at += run as u64;
                    act.text(&rest[..run], self.at);
                    rest = &rest[run..];
                    continue;
                }
            }
            if byte < 0x80 && self.partial.is_empty() {
                self.at += 1;
                self.byte(byte, act);
                rest = &rest[1..];
            } else {
                rest = self.multibyte(rest, act);
            }
        }
    }

    /// Consume one non-ASCII character, or as much of it as has arrived.
    /// Invalid bytes are dropped without a replacement, as xterm.js does.
    fn multibyte<'a>(&mut self, bytes: &'a [u8], act: &mut impl Act) -> &'a [u8] {
        let byte = bytes[0];
        if self.partial.is_empty() {
            self.at += 1;
            if matches!(byte, 0xc2..=0xf4) {
                if self.state == State::Ground {
                    self.begun = self.at - 1;
                }
                self.partial.push(byte);
            }
            return &bytes[1..];
        }
        if !matches!(byte, 0x80..=0xbf) {
            self.partial.clear();
            return bytes;
        }
        self.at += 1;
        self.partial.push(byte);
        let length = match self.partial[0] {
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            _ => 4,
        };
        if self.partial.len() == length {
            let c = std::str::from_utf8(&self.partial).ok().and_then(|text| text.chars().next());
            self.partial.clear();
            if let Some(c) = c.filter(|c| *c != '\u{feff}') {
                self.character(c, act);
            }
        }
        &bytes[1..]
    }

    fn character(&mut self, c: char, act: &mut impl Act) {
        // The 8-bit spelling of `ESC` followed by a letter.
        if let 0x80..=0x9f = u32::from(c) {
            let start = self.at - 2;
            self.finish_string(c == '\u{9c}', act);
            self.enter(State::Escape, start);
            if c != '\u{9c}' {
                self.byte(u32::from(c) as u8 - 0x40, act);
            } else {
                self.state = State::Ground;
            }
            return;
        }
        match self.state {
            State::Ground => act.print(c, self.at),
            State::Osc | State::DcsPayload => {
                self.string(c.encode_utf8(&mut [0; 4]).as_bytes());
            }
            State::CsiIgnore | State::DcsIgnore | State::Ignored => {}
            _ => self.state = State::Ground,
        }
    }

    fn enter(&mut self, state: State, begun: u64) {
        self.state = state;
        self.begun = begun;
        self.csi.clear();
        self.header.clear();
        self.string.clear();
        self.too_long = false;
    }
    fn string(&mut self, bytes: &[u8]) {
        if self.string.len() + bytes.len() > STRING_LIMIT {
            self.too_long = true;
            self.string = Vec::new();
        } else if !self.too_long {
            self.string.extend_from_slice(bytes);
        }
    }
    fn finish_string(&mut self, complete: bool, act: &mut impl Act) {
        if complete && !self.too_long {
            match self.state {
                State::Osc => act.osc(&self.string, self.at),
                State::DcsPayload => act.dcs(&self.header, &self.string, self.at),
                _ => {}
            }
        }
        if self.string.capacity() > 1024 {
            self.string = Vec::new();
        }
    }

    fn byte(&mut self, byte: u8, act: &mut impl Act) {
        use State::*;
        match byte {
            0x1b => {
                self.finish_string(true, act);
                return self.enter(Escape, self.at - 1);
            }
            // CAN and SUB abandon whatever was in progress.
            0x18 | 0x1a => {
                self.state = Ground;
                return act.control(byte, self.at);
            }
            _ => {}
        }
        match self.state {
            Osc => match byte {
                0x07 => {
                    self.finish_string(true, act);
                    self.state = Ground;
                }
                0x20.. => self.string(&[byte]),
                _ => {}
            },
            DcsPayload => match byte {
                0x7f => {}
                _ => self.string(&[byte]),
            },
            DcsEntry | DcsParam | DcsIntermediate => self.dcs_header(byte),
            DcsIgnore | Ignored => {}
            // Controls take effect in the middle of a sequence.
            _ if byte < 0x20 => act.control(byte, self.at),
            Ground => {}
            _ if byte == 0x7f => {}
            Escape => match byte {
                b'[' => self.state = CsiEntry,
                b']' => self.state = Osc,
                b'P' => self.state = DcsEntry,
                b'X' | b'^' | b'_' => self.state = Ignored,
                0x20..=0x2f => {
                    self.csi.intermediate = byte;
                    self.state = EscapeIntermediate;
                }
                _ => {
                    self.state = Ground;
                    act.escape(0, byte, self.at);
                }
            },
            EscapeIntermediate => match byte {
                // No sequence we know has two.
                0x20..=0x2f => self.csi.intermediate = 0xff,
                _ => {
                    self.state = Ground;
                    act.escape(self.csi.intermediate, byte, self.at);
                }
            },
            CsiEntry | CsiParam | CsiIntermediate | CsiIgnore => match byte {
                0x40.. => {
                    let ignored = self.state == CsiIgnore;
                    self.state = Ground;
                    if !ignored {
                        self.csi.last = byte;
                        act.csi(&self.csi, self.at);
                    }
                }
                _ if self.state == CsiIgnore => {}
                0x20..=0x2f => {
                    let second = self.state == CsiIntermediate;
                    self.csi.intermediate = if second { 0xff } else { byte };
                    self.state = CsiIntermediate;
                }
                _ if self.state == CsiIntermediate => self.state = CsiIgnore,
                b'<'..=b'?' if self.state == CsiEntry => {
                    self.csi.prefix = byte;
                    self.state = CsiParam;
                }
                b'<'..=b'?' => self.state = CsiIgnore,
                _ => {
                    self.csi.byte(byte);
                    self.state = CsiParam;
                }
            },
        }
    }

    /// Parameters are skipped: the one request we answer has none.
    fn dcs_header(&mut self, byte: u8) {
        use State::*;
        match byte {
            // No supported header needs more than a prefix, an intermediate and a final.
            _ if self.header.len() >= 3 => self.state = DcsIgnore,
            0x40..=0x7e => {
                self.header.push(byte);
                self.state = DcsPayload;
            }
            0x20..=0x2f => {
                self.header.push(byte);
                self.state = DcsIntermediate;
            }
            0x30..=0x3f if self.state == DcsIntermediate => self.state = DcsIgnore,
            b'<'..=b'?' if self.state == DcsParam => self.state = DcsIgnore,
            b'<'..=b'?' => {
                self.header.push(byte);
                self.state = DcsParam;
            }
            0x30..=0x3b => self.state = DcsParam,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Log(Vec<String>);

    impl Act for Log {
        fn text(&mut self, run: &[u8], _: u64) {
            // Runs may be split anywhere; join them to compare.
            let run = String::from_utf8_lossy(run);
            match self.0.last_mut().filter(|last| last.starts_with('\'')) {
                Some(last) => last.push_str(&run),
                None => self.0.push(format!("'{run}")),
            }
        }
        fn print(&mut self, c: char, _: u64) {
            self.text(c.encode_utf8(&mut [0; 4]).as_bytes(), 0);
        }
        fn control(&mut self, byte: u8, _: u64) {
            self.0.push(format!("ctl {byte:02x}"));
        }
        fn escape(&mut self, intermediate: u8, last: u8, _: u64) {
            self.0.push(format!("esc {intermediate:x} {}", last as char));
        }
        fn csi(&mut self, csi: &Csi, _: u64) {
            let params: Vec<_> =
                (0..csi.len()).map(|i| format!("{}{:?}", csi.get(i), csi.subs(i))).collect();
            self.0.push(format!(
                "csi {:x} {} {:x} {}",
                csi.prefix,
                params.join(" "),
                csi.intermediate,
                csi.last as char
            ));
        }
        fn osc(&mut self, payload: &[u8], at: u64) {
            self.0.push(format!("osc {} @{at}", String::from_utf8_lossy(payload)));
        }
        fn dcs(&mut self, header: &[u8], payload: &[u8], _: u64) {
            self.0.push(format!(
                "dcs {} {}",
                String::from_utf8_lossy(header),
                String::from_utf8_lossy(payload)
            ));
        }
    }

    fn parse(parts: &[&[u8]]) -> (Vec<String>, Parser) {
        let (mut log, mut parser) = (Log::default(), Parser::default());
        for part in parts {
            parser.feed(part, &mut log);
        }
        (log.0, parser)
    }

    const MIXED: &[u8] =
        "aé日\x1b[1;31mred\x1b[38:2::1:2:3m\x1b[?2004h\x1b]0;t é\x07\x1b]8;;u\x1b\\\
        \x1b(0q\r\n\x1bP$qm\x1b\\\x1b[3\x085Gx\x1b_ignored\x1b\\\u{9b}2Jz"
            .as_bytes();

    #[test]
    fn every_split_gives_the_same_actions() {
        let (whole, _) = parse(&[MIXED]);
        assert_eq!(
            whole,
            [
                "'aé日",
                "csi 0 1[] 31[] 0 m",
                "'red",
                "csi 0 38[2, -1, 1, 2, 3] 0 m",
                "csi 3f 2004[] 0 h",
                "osc 0;t é @47",
                "osc 8;;u @54",
                "esc 0 \\",
                "esc 28 0",
                "'q",
                "ctl 0d",
                "ctl 0a",
                "dcs $q m",
                "esc 0 \\",
                "ctl 08",
                "csi 0 35[] 0 G",
                "'x",
                "esc 0 \\",
                "csi 0 2[] 0 J",
                "'z",
            ]
        );
        for split in 0..=MIXED.len() {
            assert_eq!(parse(&[&MIXED[..split], &MIXED[split..]]).0, whole, "split at {split}");
        }
        let bytes: Vec<_> = MIXED.chunks(1).collect();
        assert_eq!(parse(&bytes).0, whole);
    }

    #[test]
    fn knows_where_an_unfinished_sequence_started() {
        for (input, settled) in [
            (b"ab\x1b[3".as_slice(), 2),
            (b"ab\xe6\x97".as_slice(), 2),
            (b"ab\x1b]0;title".as_slice(), 2),
            (b"\x1b]0;title\x1b".as_slice(), 9),
            (b"ab\x1b[3m".as_slice(), 6),
            (b"a\xff\xfeb".as_slice(), 4),
        ] {
            assert_eq!(parse(&[input]).1.settled(), settled, "{input:?}");
        }
    }

    #[test]
    fn survives_nonsense() {
        assert_eq!(parse(&[b"\x1b[1\x18a\xc3(\x1b[>1>2xb"]).0, ["ctl 18", "'a(b"]);
        let many = [b"\x1b[".as_slice(), &b"9;".repeat(100), b"m"].concat();
        assert_eq!(parse(&[&many]).0.len(), 1);
        let long = [b"\x1b]52;c;".as_slice(), &vec![b'x'; STRING_LIMIT * 2], b"\x07ok"].concat();
        assert_eq!(parse(&[&long]).0, ["'ok"]);
        let header = [b"\x1bP".as_slice(), &vec![b'$'; STRING_LIMIT], b"qm\x1b\\ok"].concat();
        assert_eq!(parse(&[&header]).0, ["esc 0 \\", "'ok"]);
    }
}
