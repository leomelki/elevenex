//! The terminal's state and what each sequence does to it.

use super::{
    Size,
    buffer::{Buffer, Saved},
    parser::{Act, Csi, Parser},
    row::{
        BLINK, BOLD, CLUSTER, Cell, DIM, HIDDEN, INVERSE, ITALIC, OVERLINE, PALETTE, RGB, Row,
        STRIKE, TAIL, UNDERLINE, UNDERLINE_SHIFT, WIDE,
    },
    width::width,
};
use rustc_hash::FxHashMap;
use std::{collections::BTreeMap, hash::Hash, sync::Arc};

/// Longer links are shown as plain text after a restore.
const LINK_LIMIT: usize = 2083;
/// Combining marks beyond this are decoration nobody can read.
const CLUSTER_LIMIT: usize = 64;

/// Set when output comes from a Windows pseudo console, with the build number
/// of Windows. xterm.js is configured with the same value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Conpty(pub u32);

impl Conpty {
    /// Older ones break long lines themselves instead of letting them wrap.
    fn breaks_lines(self) -> bool {
        self.0 < 21376
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Modes {
    pub application_cursor: bool,
    pub application_keypad: bool,
    pub bracketed_paste: bool,
    pub focus_events: bool,
    pub origin: bool,
    pub wrap: bool,
    pub reverse_wrap: bool,
    pub insert: bool,
    pub newline: bool,
    pub cursor_hidden: bool,
    pub cursor_blink: bool,
    pub synchronized: bool,
    /// DECSET numbers, 0 when off.
    pub mouse: u16,
    pub mouse_encoding: u16,
    /// DECSCUSR number.
    pub cursor_style: u8,
}

impl Default for Modes {
    fn default() -> Self {
        Self {
            application_cursor: false,
            application_keypad: false,
            bracketed_paste: false,
            focus_events: false,
            origin: false,
            wrap: true,
            reverse_wrap: false,
            insert: false,
            newline: false,
            cursor_hidden: false,
            cursor_blink: false,
            synchronized: false,
            mouse: 0,
            mouse_encoding: 0,
            cursor_style: 0,
        }
    }
}

/// The rare parts of a cell's look, shared through a table.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Extra {
    pub underline: u32,
    /// `parameters;address`, as OSC 8 carries it.
    pub link: Option<Arc<[u8]>>,
}

/// Values referred to by index from cells. Index 0 is the default value.
pub struct Table<T> {
    values: Vec<T>,
    index: FxHashMap<T, u32>,
}

impl<T: Clone + Default + Eq + Hash> Table<T> {
    fn new() -> Self {
        Self { values: vec![T::default()], index: FxHashMap::default() }
    }
    pub fn get(&self, index: u32) -> &T {
        self.values.get(index as usize).unwrap_or(&self.values[0])
    }
    fn len(&self) -> usize {
        self.values.len()
    }
    fn add(&mut self, value: T) -> u32 {
        if value == self.values[0] {
            return 0;
        }
        *self.index.entry(value.clone()).or_insert_with(|| {
            self.values.push(value);
            self.values.len() as u32 - 1
        })
    }
}

/// A request in the output that needs an answer typed back to the program.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Query {
    Status,
    Cursor { private: bool },
    Attributes,
    SecondaryAttributes,
    Mode { private: bool, mode: i32 },
    Setting([u8; 2]),
}

impl Query {
    pub fn from_csi(csi: &Csi) -> Option<Self> {
        let first = csi.get(0);
        Some(match (csi.prefix, csi.intermediate, csi.last, first) {
            (0, 0, b'n', 5) => Self::Status,
            (0, 0, b'n', 6) => Self::Cursor { private: false },
            (b'?', 0, b'n', 6) => Self::Cursor { private: true },
            (0, 0, b'c', ..=0) => Self::Attributes,
            (b'>', 0, b'c', ..=0) => Self::SecondaryAttributes,
            (0, b'$', b'p', mode) => Self::Mode { private: false, mode },
            (b'?', b'$', b'p', mode) => Self::Mode { private: true, mode },
            _ => return None,
        })
    }
    pub fn from_dcs(header: &[u8], payload: &[u8]) -> Option<Self> {
        if header != b"$q" {
            return None;
        }
        Some(Self::Setting(match payload {
            [a] => [*a, 0],
            [a, b] => [*a, *b],
            _ => [0, 0],
        }))
    }
}

pub struct Screen {
    pub(super) normal: Buffer,
    pub(super) alternate: Buffer,
    pub(super) on_alternate: bool,
    pub(super) pen: Cell,
    pub(super) modes: Modes,
    /// Which of G0 to G3 hold the line drawing set.
    pub(super) graphics: [bool; 4],
    pub(super) shift: usize,
    /// The set in use. Restoring a cursor changes it without touching the above.
    pub(super) drawing: bool,
    /// Width of the character just printed, which a combining mark joins.
    /// 0 after anything else.
    pub(super) preceding: u8,
    pub(super) title: Vec<u8>,
    /// Colours redefined by the program: palette index, or 256 and up for the
    /// foreground, background and cursor.
    pub(super) colours: BTreeMap<u16, Box<[u8]>>,
    pub(super) extras: Table<Extra>,
    pub(super) clusters: Table<Box<str>>,
    sweep_at: usize,
    conpty: Option<Conpty>,
    parser: Option<Parser>,
}

impl Screen {
    /// `history` is how many rows to keep above the screen.
    pub fn new(size: Size, history: usize, conpty: Option<Conpty>) -> Self {
        let (columns, rows) = (usize::from(size.cols), usize::from(size.rows));
        let mut normal = Buffer::new(columns, rows, Some(history));
        normal.fill(Cell::default());
        Self {
            normal,
            alternate: Buffer::new(columns, rows, None),
            on_alternate: false,
            pen: Cell::default(),
            modes: Modes::default(),
            graphics: [false; 4],
            shift: 0,
            drawing: false,
            preceding: 0,
            title: Vec::new(),
            colours: BTreeMap::new(),
            extras: Table::new(),
            clusters: Table::new(),
            sweep_at: 8192,
            conpty,
            parser: Some(Parser::default()),
        }
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        // The parser drives us, so it steps outside for the duration.
        if let Some(mut parser) = self.parser.take() {
            parser.feed(bytes, self);
            self.parser = Some(parser);
        }
    }
    /// Bytes consumed so far.
    pub fn at(&self) -> u64 {
        self.parser.as_ref().map_or(0, Parser::at)
    }
    /// Offset up to which everything has taken effect. See [`Parser::settled`].
    pub fn settled(&self) -> u64 {
        self.parser.as_ref().map_or(0, Parser::settled)
    }
    pub fn size(&self) -> Size {
        Size { cols: self.normal.columns as u16, rows: self.normal.rows as u16 }
    }
    pub fn resize(&mut self, size: Size) {
        if size == self.size() {
            return;
        }
        let (columns, rows) = (usize::from(size.cols), usize::from(size.rows));
        let reflow = !self.guesses_wrapping();
        for buffer in [&mut self.normal, &mut self.alternate] {
            buffer.resize(columns, rows, reflow, self.conpty.is_some());
        }
    }

    /// Memory it takes, roughly.
    #[cfg(test)]
    pub fn weight(&self) -> usize {
        let rows = self.normal.lines.iter().chain(&self.alternate.lines);
        rows.map(Row::weight).sum()
    }

    pub(super) fn active(&self) -> &Buffer {
        if self.on_alternate { &self.alternate } else { &self.normal }
    }
    pub(super) fn active_mut(&mut self) -> &mut Buffer {
        if self.on_alternate { &mut self.alternate } else { &mut self.normal }
    }
    fn blank(&self) -> Cell {
        self.pen.blank()
    }

    /// What to type back. The program asked; nothing here changes state.
    pub fn answer(&self, query: Query) -> Vec<u8> {
        let buffer = self.active();
        match query {
            Query::Status => b"\x1b[0n".to_vec(),
            Query::Cursor { private } => {
                let mark = if private { "?" } else { "" };
                format!("\x1b[{mark}{};{}R", buffer.y + 1, buffer.x + 1).into_bytes()
            }
            Query::Attributes => b"\x1b[?1;2c".to_vec(),
            Query::SecondaryAttributes => b"\x1b[>0;276;0c".to_vec(),
            Query::Mode { private, mode } => {
                let state = if private { self.private_mode(mode) } else { self.ansi_mode(mode) };
                let mark = if private { "?" } else { "" };
                format!("\x1b[{mark}{mode};{state}$y").into_bytes()
            }
            Query::Setting(name) => {
                let value = match &name {
                    b"\"q" => "1$r0\"q".to_owned(),
                    b"\"p" => "1$r61;1\"p".to_owned(),
                    b"r\0" => {
                        format!("1$r{};{}r", buffer.region.0 + 1, buffer.region.1 + 1)
                    }
                    b"m\0" => "1$r0m".to_owned(),
                    b" q" => {
                        let style = self.modes.cursor_style;
                        format!("1$r{} q", if style == 0 { 2 } else { style })
                    }
                    _ => "0$r".to_owned(),
                };
                format!("\x1bP{value}\x1b\\").into_bytes()
            }
        }
    }
    /// 0 unknown, 1 set, 2 reset, 3 always set, 4 always reset.
    fn ansi_mode(&self, mode: i32) -> u8 {
        match mode {
            2 => 4,
            4 => 2 - u8::from(self.modes.insert),
            12 => 3,
            20 => 2 - u8::from(self.modes.newline),
            _ => 0,
        }
    }
    fn private_mode(&self, mode: i32) -> u8 {
        let modes = &self.modes;
        let set = match mode {
            1 => modes.application_cursor,
            6 => modes.origin,
            7 => modes.wrap,
            9 | 1000 | 1002 | 1003 => i32::from(modes.mouse) == mode,
            12 => modes.cursor_blink,
            25 => !modes.cursor_hidden,
            45 => modes.reverse_wrap,
            66 => modes.application_keypad,
            47 | 1047 | 1049 => self.on_alternate,
            1004 => modes.focus_events,
            1006 | 1016 => i32::from(modes.mouse_encoding) == mode,
            1048 => true,
            2004 => modes.bracketed_paste,
            2026 => modes.synchronized,
            8 => return 3,
            67 | 1005 | 1015 => return 4,
            _ => return 0,
        };
        2 - u8::from(set)
    }

    fn put(&mut self, c: char, at: u64) {
        self.active_mut().now = at;
        let c = if self.drawing { line_drawing(c) } else { c };
        let columns = self.normal.columns;
        let own = width(c);
        if let (0, Some(x)) = (own, self.just_printed()) {
            return self.join(x, c);
        }
        let (pen, blank, modes) = (self.pen, self.blank(), self.modes);
        let taken = usize::from(own);
        if self.active().x + taken > columns {
            if modes.wrap {
                let buffer = self.active_mut();
                let y = buffer.y;
                // A wide character does not fit the last column. Leave it empty.
                for x in buffer.x..columns {
                    buffer.edit(y, |row| break_wide(row, x, blank) | row.set(x, blank));
                }
                self.wrap();
            } else {
                let buffer = self.active_mut();
                buffer.x = columns - 1;
                if own == 2 {
                    buffer.edit(buffer.y, |row| mend(row, columns - 1, columns, blank));
                    return;
                }
            }
        }
        let buffer = self.active_mut();
        let (x, y) = (buffer.x, buffer.y);
        // Without a column of its own the cursor may already be past the edge.
        if x >= columns {
            return;
        }
        if modes.insert && taken > 0 {
            buffer.edit(y, |row| row.insert(x, taken, columns, blank));
        }
        let flags = pen.flags
            | match own {
                0 => TAIL,
                2 => WIDE,
                _ => 0,
            };
        buffer.edit(y, |row| {
            let mut changed = break_wide(row, x, blank);
            changed |= row.set(x, Cell { glyph: c.into(), flags, ..pen });
            if own == 2 {
                changed |= row.set(x + 1, Cell { glyph: 0, flags: pen.flags | TAIL, ..pen });
            }
            changed | mend(row, x + taken.max(1), columns, blank)
        });
        buffer.x += taken.max(1);
        self.preceding = own;
    }

    /// Column of the character a combining mark would join now.
    pub(super) fn just_printed(&self) -> Option<usize> {
        let buffer = self.active();
        let x = buffer.x.checked_sub(self.preceding.into()).filter(|_| self.preceding > 0)?;
        let cell = buffer.row(buffer.y).get(x);
        (!cell.is_empty() && cell.width() == usize::from(self.preceding)).then_some(x)
    }
    fn join(&mut self, x: usize, c: char) {
        let y = self.active().y;
        let mut cell = self.active().row(y).get(x);
        let mut cluster = match cell.glyph {
            glyph if glyph & CLUSTER != 0 => self.clusters.get(glyph & !CLUSTER).to_string(),
            glyph => char::from_u32(glyph).map(String::from).unwrap_or_default(),
        };
        if cluster.len() + c.len_utf8() > CLUSTER_LIMIT {
            return;
        }
        cluster.push(c);
        cell.glyph = CLUSTER | self.clusters.add(cluster.into_boxed_str());
        self.active_mut().edit(y, |row| row.set(x, cell));
        self.sweep();
    }

    /// Continue on the next row as part of the same line.
    fn wrap(&mut self) {
        let blank = self.blank();
        let buffer = self.active_mut();
        buffer.x = 0;
        if buffer.y == buffer.region.1 {
            buffer.scroll(blank, true);
        } else {
            buffer.y = (buffer.y + 1).min(buffer.rows - 1);
            let y = buffer.y;
            buffer.row_mut(y).wrapped = true;
        }
    }

    fn line_feed(&mut self) {
        let blank = self.blank();
        let newline = self.modes.newline;
        let buffer = self.active_mut();
        if newline {
            buffer.x = 0;
        }
        if buffer.y == buffer.region.1 {
            buffer.scroll(blank, false);
        } else if buffer.y + 1 >= buffer.rows {
            buffer.y = buffer.rows - 1;
        } else {
            buffer.y += 1;
            let y = buffer.y;
            buffer.row_mut(y).wrapped = false;
        }
        buffer.x = buffer.x.min(buffer.columns - 1);
        let (y, now) = (buffer.y, buffer.now);
        let row = buffer.row_mut(y);
        if row.stamp == 0 {
            // A blank line is output too.
            row.stamp = now;
        }
        if self.guesses_wrapping() {
            self.guess_wrapped();
        }
    }
    pub(super) fn guesses_wrapping(&self) -> bool {
        self.conpty.is_some_and(Conpty::breaks_lines)
    }
    /// Old pseudo consoles never say that a line continues.
    fn guess_wrapped(&mut self) {
        let buffer = self.active_mut();
        let index = buffer.top() + buffer.y;
        if index > 0 {
            let last = buffer.lines[index - 1].get(buffer.columns - 1);
            buffer.lines[index].wrapped = !last.is_empty() && last.glyph != u32::from(' ');
        }
    }

    fn index(&mut self) {
        let blank = self.blank();
        self.clamp();
        let buffer = self.active_mut();
        if buffer.y == buffer.region.1 {
            buffer.scroll(blank, false);
        } else {
            buffer.y = (buffer.y + 1).min(buffer.rows - 1);
        }
        self.clamp();
    }
    fn reverse_index(&mut self) {
        let blank = self.blank();
        self.clamp();
        let buffer = self.active_mut();
        if buffer.y == buffer.region.0 {
            buffer.shift(buffer.y, 1, true, blank);
        } else {
            buffer.y = buffer.y.saturating_sub(1);
            self.clamp();
        }
    }

    fn clamp(&mut self) {
        self.clamp_to(self.normal.columns - 1);
    }
    fn clamp_to(&mut self, last: usize) {
        let origin = self.modes.origin;
        let buffer = self.active_mut();
        buffer.x = buffer.x.min(last);
        buffer.y = if origin {
            buffer.y.clamp(buffer.region.0, buffer.region.1)
        } else {
            buffer.y.min(buffer.rows - 1)
        };
    }
    fn go_to(&mut self, x: usize, y: usize) {
        let from = if self.modes.origin { self.active().region.0 } else { 0 };
        let buffer = self.active_mut();
        (buffer.x, buffer.y) = (x, y.saturating_add(from));
        self.clamp();
    }
    /// Relative to a region, xterm.js adds the region's offset to the row again
    /// on every relative move. So must we, or the two would drift apart.
    fn move_by(&mut self, x: isize, y: isize) {
        self.clamp();
        let buffer = self.active();
        let (x, y) = (buffer.x.saturating_add_signed(x), buffer.y.saturating_add_signed(y));
        self.go_to(x, y);
    }
    /// Movement stops at the region's edge unless it started outside.
    fn up(&mut self, count: usize) {
        let buffer = self.active();
        let room = buffer.y.checked_sub(buffer.region.0).unwrap_or(count);
        self.move_by(0, -(room.min(count) as isize));
    }
    fn down(&mut self, count: usize) {
        let buffer = self.active();
        let room = buffer.region.1.checked_sub(buffer.y).unwrap_or(count);
        self.move_by(0, room.min(count) as isize);
    }

    fn backspace(&mut self) {
        if !self.modes.reverse_wrap {
            self.clamp();
            let buffer = self.active_mut();
            buffer.x = buffer.x.saturating_sub(1);
            return;
        }
        self.clamp_to(self.normal.columns);
        let buffer = self.active_mut();
        let y = buffer.y;
        if buffer.x > 0 {
            buffer.x -= 1;
        } else if y > buffer.region.0 && y <= buffer.region.1 && buffer.row(y).wrapped {
            buffer.row_mut(y).wrapped = false;
            buffer.y -= 1;
            buffer.x = buffer.columns - 1;
            let last = buffer.row(y - 1).get(buffer.x);
            if last.is_empty() && last.width() == 1 {
                buffer.x -= 1;
            }
        }
        self.clamp();
    }

    fn save_cursor(&mut self) {
        let (pen, graphics) = (Cell { extra: 0, ..self.pen }, self.drawing);
        let buffer = self.active_mut();
        let x = buffer.x.min(buffer.columns - 1);
        buffer.saved = Saved { x, y: buffer.y as isize, pen, graphics };
    }
    fn restore_cursor(&mut self) {
        let saved = self.active().saved;
        let buffer = self.active_mut();
        buffer.x = saved.x;
        buffer.y = usize::try_from(saved.y).unwrap_or(0);
        // The link and underline colour in use are not part of what was saved.
        self.pen = Cell { extra: self.pen.extra, ..saved.pen };
        self.drawing = saved.graphics;
        self.clamp();
    }

    fn erase_row(&mut self, y: usize, from: usize, to: usize, unwrap: bool) {
        let (blank, columns) = (self.blank(), self.normal.columns);
        let buffer = self.active_mut();
        buffer.edit(y, |row| row.erase(from, to, columns, blank));
        if unwrap {
            buffer.row_mut(y).wrapped = false;
        }
    }
    fn erase_rows(&mut self, rows: std::ops::Range<usize>) {
        let columns = self.normal.columns;
        for y in rows {
            self.erase_row(y, 0, columns, true);
        }
    }
    fn erase_display(&mut self, what: i32) {
        self.clamp_to(self.normal.columns);
        let (columns, rows) = (self.normal.columns, self.normal.rows);
        let (x, y) = (self.active().x, self.active().y);
        match what {
            0 => {
                self.erase_row(y, x, columns, x == 0);
                self.erase_rows(y + 1..rows);
            }
            1 => {
                self.erase_row(y, 0, x + 1, true);
                if x + 1 >= columns && y + 1 < rows {
                    self.active_mut().row_mut(y + 1).wrapped = false;
                }
                self.erase_rows(0..y);
            }
            2 => self.erase_rows(0..rows),
            3 => self.active_mut().drop_scrollback(),
            _ => {}
        }
    }
    fn erase_line(&mut self, what: i32) {
        self.clamp_to(self.normal.columns);
        let columns = self.normal.columns;
        let (x, y) = (self.active().x, self.active().y);
        match what {
            0 => self.erase_row(y, x, columns, x == 0),
            1 => self.erase_row(y, 0, x + 1, false),
            2 => self.erase_row(y, 0, columns, true),
            _ => {}
        }
    }
    /// Insert or delete `count` columns at `x` in every row of the region.
    fn shift_columns(&mut self, x: usize, count: usize, insert: bool) {
        let (blank, columns) = (self.blank(), self.normal.columns);
        let buffer = self.active_mut();
        if !buffer.in_region() {
            return;
        }
        let x = x % columns;
        for y in buffer.region.0..=buffer.region.1 {
            buffer.edit(y, |row| {
                row.wrapped = false;
                if insert {
                    row.insert(x, count, columns, blank)
                } else {
                    row.delete(x, count, columns, blank)
                }
            });
        }
    }

    fn set_alternate(&mut self, on: bool) {
        if on == self.on_alternate {
            return;
        }
        let blank = self.blank();
        let (from, to) = if on {
            (&mut self.normal, &mut self.alternate)
        } else {
            (&mut self.alternate, &mut self.normal)
        };
        (to.x, to.y) = (from.x, from.y);
        if on {
            to.fill(blank);
        } else {
            from.clear();
        }
        self.on_alternate = on;
    }

    fn set_private_mode(&mut self, mode: i32, on: bool) {
        let modes = &mut self.modes;
        match mode {
            1 => modes.application_cursor = on,
            2 if on => {
                self.graphics = [false; 4];
                self.drawing = false;
            }
            6 => {
                modes.origin = on;
                self.go_to(0, 0);
            }
            7 => modes.wrap = on,
            12 => modes.cursor_blink = on,
            25 => modes.cursor_hidden = !on,
            45 => modes.reverse_wrap = on,
            66 => modes.application_keypad = on,
            9 | 1000 | 1002 | 1003 => modes.mouse = if on { mode as u16 } else { 0 },
            1006 | 1016 => modes.mouse_encoding = if on { mode as u16 } else { 0 },
            1004 => modes.focus_events = on,
            2004 => modes.bracketed_paste = on,
            2026 => modes.synchronized = on,
            1048 if on => self.save_cursor(),
            1048 => self.restore_cursor(),
            47 | 1047 | 1049 => {
                if on && mode == 1049 {
                    self.save_cursor();
                }
                self.set_alternate(on);
                if !on && mode == 1049 {
                    self.restore_cursor();
                }
            }
            _ => {}
        }
    }

    fn soft_reset(&mut self) {
        self.modes = Modes {
            newline: self.modes.newline,
            cursor_blink: self.modes.cursor_blink,
            mouse: self.modes.mouse,
            mouse_encoding: self.modes.mouse_encoding,
            ..Modes::default()
        };
        self.pen = Cell::default();
        self.graphics = [false; 4];
        self.shift = 0;
        self.drawing = false;
        let buffer = self.active_mut();
        buffer.region = (0, buffer.rows - 1);
        buffer.saved = Saved::default();
    }
    fn full_reset(&mut self) {
        let fresh = Self::new(self.size(), self.normal.history(), self.conpty);
        let old = std::mem::replace(self, fresh);
        self.normal.lost = old.active().now;
        self.modes = Modes {
            newline: old.modes.newline,
            cursor_blink: old.modes.cursor_blink,
            cursor_hidden: old.modes.cursor_hidden,
            ..Modes::default()
        };
        self.title = old.title;
        self.colours = old.colours;
    }

    fn style(&mut self, csi: &Csi) {
        let mut index = 0;
        while index < csi.len() {
            let code = csi.get(index);
            let pen = &mut self.pen;
            let on = |flags: &mut u16, bit: u16, set: bool| {
                *flags = if set { *flags | bit } else { *flags & !bit };
            };
            match code {
                0 => {
                    let extra = pen.extra;
                    *pen = Cell { extra, ..Cell::default() };
                    self.set_underline(None, 0);
                }
                1 => on(&mut pen.flags, BOLD, true),
                2 => on(&mut pen.flags, DIM, true),
                3 | 23 => on(&mut pen.flags, ITALIC, code == 3),
                4 | 21 | 24 => {
                    let style = match (code, csi.subs(index).first()) {
                        (21, _) => 2,
                        (24, _) => 0,
                        (_, Some(style @ 0..=5)) => *style as u16,
                        _ => 1,
                    };
                    pen.flags = pen.flags & !UNDERLINE | style << UNDERLINE_SHIFT;
                }
                5 | 25 => on(&mut pen.flags, BLINK, code == 5),
                7 | 27 => on(&mut pen.flags, INVERSE, code == 7),
                8 | 28 => on(&mut pen.flags, HIDDEN, code == 8),
                9 | 29 => on(&mut pen.flags, STRIKE, code == 9),
                22 => on(&mut pen.flags, BOLD | DIM, false),
                53 | 55 => on(&mut pen.flags, OVERLINE, code == 53),
                30..=37 => pen.fg = PALETTE | (code - 30) as u32,
                90..=97 => pen.fg = PALETTE | (code - 90 + 8) as u32,
                39 => pen.fg = 0,
                40..=47 => pen.bg = PALETTE | (code - 40) as u32,
                100..=107 => pen.bg = PALETTE | (code - 100 + 8) as u32,
                49 => pen.bg = 0,
                59 => self.set_underline(None, 0),
                38 | 48 | 58 => {
                    let (colour, used) = colour(csi, index);
                    index += used;
                    if let Some(colour) = colour {
                        match code {
                            38 => self.pen.fg = colour,
                            48 => self.pen.bg = colour,
                            _ => self.set_underline(None, colour),
                        }
                    }
                }
                _ => {}
            }
            index += 1;
        }
    }
    /// Change the pen's link (when given) or its underline colour.
    fn set_underline(&mut self, link: Option<Option<Arc<[u8]>>>, colour: u32) {
        let old = self.extras.get(self.pen.extra.into());
        let new = match link {
            Some(link) => Extra { link, underline: old.underline },
            None => Extra { link: old.link.clone(), underline: colour },
        };
        if new != *old {
            // A table that stays full after a sweep loses the decoration only.
            self.pen.extra = u16::try_from(self.extras.add(new)).unwrap_or(0);
            self.sweep();
        }
    }

    /// Forget table entries no cell refers to any more.
    fn sweep(&mut self) {
        if self.extras.len() + self.clusters.len() < self.sweep_at {
            return;
        }
        let (mut extras, mut clusters) = (Table::new(), Table::new());
        let (old_extras, old_clusters) = (&self.extras, &self.clusters);
        let mut keep = |cell: &mut Cell| {
            if cell.extra != 0 {
                let id = extras.add(old_extras.get(cell.extra.into()).clone());
                cell.extra = u16::try_from(id).unwrap_or(0);
            }
            if cell.glyph & CLUSTER != 0 {
                cell.glyph =
                    CLUSTER | clusters.add(old_clusters.get(cell.glyph & !CLUSTER).clone());
            }
        };
        keep(&mut self.pen);
        self.normal.each_cell(&mut keep);
        self.alternate.each_cell(&mut keep);
        self.extras = extras;
        self.clusters = clusters;
        self.sweep_at = (2 * (self.extras.len() + self.clusters.len())).clamp(8192, 65536);
    }

    fn set_colour(&mut self, index: u16, value: &[u8]) {
        if value == b"?" || value.is_empty() || value.len() > 64 {
            return;
        }
        self.colours.insert(index, value.into());
    }
}

impl Act for Screen {
    fn text(&mut self, run: &[u8], at: u64) {
        self.active_mut().now = at;
        if self.drawing || self.modes.insert {
            for byte in run {
                self.put(char::from(*byte), at);
            }
            return;
        }
        let (pen, blank) = (self.pen, self.blank());
        let (columns, wrap) = (self.normal.columns, self.modes.wrap);
        let mut rest = run;
        while !rest.is_empty() {
            if self.active().x >= columns {
                if wrap {
                    self.wrap();
                } else {
                    // Everything lands on the last column; only the end stays.
                    self.active_mut().x = columns - 1;
                    rest = &rest[rest.len() - 1..];
                }
            }
            let buffer = self.active_mut();
            let (x, y) = (buffer.x, buffer.y);
            let (now, later) = rest.split_at(rest.len().min(columns - x));
            buffer.edit(y, |row| {
                let broken = break_wide(row, x, blank);
                let written = row.write(x, now, pen, columns);
                broken | written | mend(row, x + now.len(), columns, blank)
            });
            buffer.x += now.len();
            rest = later;
        }
        self.preceding = 1;
    }
    fn print(&mut self, c: char, at: u64) {
        self.put(c, at);
    }

    fn control(&mut self, byte: u8, at: u64) {
        self.active_mut().now = at;
        self.preceding = 0;
        match byte {
            0x08 => self.backspace(),
            b'\t' => {
                let buffer = self.active_mut();
                if buffer.x < buffer.columns {
                    buffer.x = buffer.next_tab(buffer.x);
                }
            }
            b'\n' | 0x0b | 0x0c => self.line_feed(),
            b'\r' => self.active_mut().x = 0,
            0x0e | 0x0f => self.select_set(usize::from(byte == 0x0e)),
            _ => {}
        }
    }

    fn escape(&mut self, intermediate: u8, last: u8, at: u64) {
        self.active_mut().now = at;
        self.preceding = 0;
        match (intermediate, last) {
            (0, b'7') => self.save_cursor(),
            (0, b'8') => self.restore_cursor(),
            (0, b'D') => self.index(),
            (0, b'E') => {
                self.active_mut().x = 0;
                self.index();
            }
            (0, b'H') => {
                let buffer = self.active_mut();
                let x = buffer.x;
                if let Some(tab) = buffer.tabs.get_mut(x) {
                    *tab = true;
                }
            }
            (0, b'M') => self.reverse_index(),
            (0, b'=' | b'>') => self.modes.application_keypad = last == b'=',
            (0, b'c') => self.full_reset(),
            (0, b'n' | b'}') => self.select_set(2),
            (0, b'o' | b'|') => self.select_set(3),
            (0, b'~') => self.select_set(1),
            (b'%', b'@' | b'G') => {
                self.graphics[0] = false;
                self.select_set(0);
            }
            (b'(' | b')' | b'*' | b'+' | b'-' | b'.', _) => {
                let set = match intermediate {
                    b'(' => 0,
                    b')' | b'-' => 1,
                    b'*' | b'.' => 2,
                    _ => 3,
                };
                self.graphics[set] = last == b'0';
                if set == self.shift {
                    self.drawing = self.graphics[set];
                }
            }
            (b'#', b'8') => {
                self.go_to(0, 0);
                let line = u16::from(self.pen.flags & UNDERLINE != 0) << UNDERLINE_SHIFT;
                let flags = self.pen.flags & !UNDERLINE | line;
                let cell = Cell { glyph: u32::from('E'), extra: 0, flags, ..self.pen };
                let columns = self.normal.columns;
                let buffer = self.active_mut();
                for y in buffer.y..buffer.rows {
                    let now = buffer.now;
                    *buffer.row_mut(y) = Row::blank(columns, cell, false);
                    buffer.row_mut(y).stamp = now;
                }
                self.go_to(0, 0);
            }
            _ => {}
        }
    }

    fn csi(&mut self, csi: &Csi, at: u64) {
        self.active_mut().now = at;
        let printed = self.just_printed();
        self.preceding = 0;
        let (blank, columns) = (self.blank(), self.normal.columns);
        let count = csi.count(0);
        match (csi.prefix, csi.intermediate, csi.last) {
            (0, 0, b'A') => self.up(count),
            (0, 0, b'B') => self.down(count),
            (0, 0, b'C' | b'a') => self.move_by(count as isize, 0),
            (0, 0, b'D') => self.move_by(-(count as isize), 0),
            (0, 0, b'e') => self.move_by(0, count as isize),
            (0, 0, b'E') => {
                self.down(count);
                self.active_mut().x = 0;
            }
            (0, 0, b'F') => {
                self.up(count);
                self.active_mut().x = 0;
            }
            (0, 0, b'G' | b'`') => self.go_to(count - 1, self.active().y),
            (0, 0, b'd') => self.go_to(self.active().x, count - 1),
            (0, 0, b'H' | b'f') => {
                if csi.last == b'H' && self.guesses_wrapping() {
                    self.guess_wrapped();
                }
                self.go_to(csi.count(1) - 1, count - 1);
            }
            (0, 0, b'I') => {
                let buffer = self.active_mut();
                for _ in 0..count.min(columns) {
                    if buffer.x < columns {
                        buffer.x = buffer.next_tab(buffer.x);
                    }
                }
            }
            (0, 0, b'Z') => {
                let buffer = self.active_mut();
                for _ in 0..count.min(columns) {
                    if buffer.x < columns {
                        buffer.x = buffer.previous_tab(buffer.x);
                    }
                }
            }
            (0 | b'?', 0, b'J') => self.erase_display(csi.get(0)),
            (0 | b'?', 0, b'K') => self.erase_line(csi.get(0)),
            (0, 0, b'L' | b'M') => {
                self.clamp();
                let buffer = self.active_mut();
                if buffer.in_region() {
                    buffer.shift(buffer.y, count, csi.last == b'L', blank);
                    buffer.x = 0;
                }
            }
            (0, 0, b'S') => {
                let buffer = self.active_mut();
                buffer.shift(buffer.region.0, count, false, blank);
            }
            (0, 0, b'T') => {
                let buffer = self.active_mut();
                buffer.shift(buffer.region.0, count, true, Cell::default());
            }
            (0, 0, b'@' | b'P' | b'X') => {
                self.clamp();
                let buffer = self.active_mut();
                let (x, y) = (buffer.x, buffer.y);
                buffer.edit(y, |row| match csi.last {
                    b'@' => row.insert(x, count, columns, blank),
                    b'P' => row.delete(x, count, columns, blank),
                    _ => row.erase(x, x.saturating_add(count), columns, blank),
                });
            }
            (0, b' ', b'@' | b'A') => self.shift_columns(0, count, csi.last == b'A'),
            (0, b'\'', b'}' | b'~') => {
                let x = self.active().x;
                self.shift_columns(x, count, csi.last == b'}');
            }
            (0, 0, b'b') => {
                let Some(x) = printed else { return };
                let buffer = self.active();
                let text = self.glyph_text(buffer.row(buffer.y).get(x).glyph);
                // Repeating a full screen twice over shows everything there is.
                for _ in 0..count.min(2 * columns * self.normal.rows) {
                    for c in text.chars() {
                        self.put(c, at);
                    }
                }
                self.preceding = 0;
            }
            (0, 0, b'g') => {
                let buffer = self.active_mut();
                let x = buffer.x;
                match csi.get(0) {
                    0 => {
                        if let Some(tab) = buffer.tabs.get_mut(x) {
                            *tab = false;
                        }
                    }
                    3 => buffer.tabs.fill(false),
                    _ => {}
                }
            }
            (0, 0, b'h' | b'l') => {
                let on = csi.last == b'h';
                for index in 0..csi.len() {
                    match csi.get(index) {
                        4 => self.modes.insert = on,
                        20 => self.modes.newline = on,
                        _ => {}
                    }
                }
            }
            (b'?', 0, b'h' | b'l') => {
                for index in 0..csi.len() {
                    self.set_private_mode(csi.get(index), csi.last == b'h');
                }
            }
            (0, 0, b'm') => self.style(csi),
            (0, b'!', b'p') => self.soft_reset(),
            (0, b' ', b'q') => self.modes.cursor_style = csi.get(0).clamp(0, 6) as u8,
            (0, 0, b'r') => {
                let rows = self.normal.rows;
                let bottom = match usize::try_from(csi.get(1)) {
                    Ok(bottom @ 1..) if bottom <= rows => bottom,
                    _ => rows,
                };
                if bottom > count {
                    self.active_mut().region = (count - 1, bottom - 1);
                    self.go_to(0, 0);
                }
            }
            (0, 0, b's') => self.save_cursor(),
            (0, 0, b'u') => self.restore_cursor(),
            _ => {}
        }
    }

    fn osc(&mut self, payload: &[u8], _: u64) {
        self.preceding = 0;
        let (code, value) = match payload.iter().position(|byte| *byte == b';') {
            Some(at) => (&payload[..at], &payload[at + 1..]),
            None => (payload, &[][..]),
        };
        match code {
            b"0" | b"2" => self.title = value[..value.len().min(1024)].to_vec(),
            b"8" => {
                let Some(at) = value.iter().position(|byte| *byte == b';') else { return };
                let address = &value[at + 1..];
                let link = (!address.is_empty() && value.len() <= LINK_LIMIT).then(|| value.into());
                self.set_underline(Some(link), 0);
            }
            b"4" => {
                let mut parts = value.split(|byte| *byte == b';');
                while let (Some(index), Some(spec)) = (parts.next(), parts.next()) {
                    let index = std::str::from_utf8(index).ok().and_then(|text| text.parse().ok());
                    if let Some(index @ 0..=255u16) = index {
                        self.set_colour(index, spec);
                    }
                }
            }
            b"10" | b"11" | b"12" => {
                let first = 256 + u16::from(code[1] - b'0');
                for (index, spec) in (first..=258).zip(value.split(|byte| *byte == b';')) {
                    self.set_colour(index, spec);
                }
            }
            b"104" if value.is_empty() => self.colours.retain(|index, _| *index > 255),
            b"104" => {
                for index in value.split(|byte| *byte == b';') {
                    let index = std::str::from_utf8(index).ok().and_then(|text| text.parse().ok());
                    if let Some(index @ 0..=255u16) = index {
                        self.colours.remove(&index);
                    }
                }
            }
            b"110" | b"111" | b"112" => {
                self.colours.remove(&(256 + u16::from(code[2] - b'0')));
            }
            _ => {}
        }
    }
    fn dcs(&mut self, _: &[u8], _: &[u8], _: u64) {
        self.preceding = 0;
    }
}

impl Screen {
    fn select_set(&mut self, set: usize) {
        self.shift = set;
        self.drawing = self.graphics[set];
    }
    pub(super) fn glyph_text(&self, glyph: u32) -> String {
        if glyph & CLUSTER != 0 {
            self.clusters.get(glyph & !CLUSTER).to_string()
        } else {
            char::from_u32(glyph).filter(|c| *c != '\0').map(String::from).unwrap_or_default()
        }
    }
}

/// Before writing at `x`: a wide character that starts just left of it is cut.
fn break_wide(row: &mut Row, x: usize, blank: Cell) -> bool {
    x > 0 && row.get(x - 1).width() == 2 && row.set(x - 1, blank)
}
/// After writing up to `x`: what is left of a wide character becomes empty.
fn mend(row: &mut Row, x: usize, columns: usize, blank: Cell) -> bool {
    let cell = row.get(x);
    x < columns && cell.width() == 0 && cell.is_empty() && row.set(x, blank)
}

/// Read an extended colour, in both the `;` and the `:` spelling. Returns how
/// many further parameters it used.
fn colour(csi: &Csi, index: usize) -> (Option<u32>, usize) {
    let rgb = |r: i32, g: i32, b: i32| {
        let part = |value: i32| (value.max(0) as u32) & 0xff;
        Some(RGB | part(r) << 16 | part(g) << 8 | part(b))
    };
    let palette = |index: i32| Some(PALETTE | (index.max(0) as u32) & 0xff);
    match csi.subs(index) {
        [] => match csi.get(index + 1) {
            5 => (palette(csi.get(index + 2)), 2),
            2 => (rgb(csi.get(index + 2), csi.get(index + 3), csi.get(index + 4)), 4),
            _ => (None, csi.len()),
        },
        [5, value, ..] => (palette(*value), 0),
        // The value after the 2 names a colour space, usually left empty.
        [2, rest @ ..] => {
            let part = |index: usize| rest.get(index).copied().unwrap_or(0);
            (rgb(part(1), part(2), part(3)), 0)
        }
        _ => (None, 0),
    }
}

fn line_drawing(c: char) -> char {
    const SET: [char; 31] = [
        '◆', '▒', '␉', '␌', '␍', '␊', '°', '±', '␤', '␋', '┘', '┐', '┌', '└', '┼', '⎺', '⎻', '─',
        '⎼', '⎽', '├', '┤', '┴', '┬', '│', '≤', '≥', 'π', '≠', '£', '·',
    ];
    let index = u32::from(c).wrapping_sub(u32::from('`')) as usize;
    SET.get(index).copied().unwrap_or(c)
}
