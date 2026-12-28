//! Writes a screen as output that recreates it in a fresh xterm.js.

use super::{
    buffer::{Buffer, SCROLLBACK, Saved},
    row::{
        BLINK, BOLD, Cell, DIM, HIDDEN, INVERSE, ITALIC, OVERLINE, PALETTE, RGB, Row, STRIKE,
        UNDERLINE, UNDERLINE_SHIFT,
    },
    screen::Screen,
};
use std::io::Write;

/// Reset, including what xterm.js leaves alone: cursor visibility and blinking,
/// newline mode and redefined colours.
const FRESH: &[u8] =
    b"\x1bc\x1b[?25h\x1b[?12l\x1b[20l\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07";

impl Screen {
    /// Output that shows this screen with its scrollback, cursor, colours and
    /// modes on a terminal of the same size. When that would take more than
    /// `budget` bytes, the oldest scrollback is left out.
    pub fn snapshot(&self, budget: usize) -> Vec<u8> {
        let mut above = self.normal.top().min(SCROLLBACK);
        loop {
            let mut painter = Painter { screen: self, out: FRESH.to_vec(), pen: Cell::default() };
            painter.screen(above);
            if painter.out.len() <= budget || above == 0 {
                return painter.out;
            }
            above /= 2;
        }
    }
}

/// Positions are written with `f` rather than `H`, which makes xterm.js guess
/// about wrapped lines when it is set up for an old Windows console.
struct Painter<'a> {
    screen: &'a Screen,
    out: Vec<u8>,
    /// The style the receiving terminal is at.
    pen: Cell,
}

impl Painter<'_> {
    fn emit(&mut self, arguments: std::fmt::Arguments<'_>) {
        // Writing to memory cannot fail.
        let _ = self.out.write_fmt(arguments);
    }

    fn screen(&mut self, above: usize) {
        let screen = self.screen;
        for (index, value) in &screen.colours {
            match index {
                0..=255 => self.emit(format_args!("\x1b]4;{index};")),
                _ => self.emit(format_args!("\x1b]{};", index - 256 + 10)),
            }
            self.out.extend_from_slice(value);
            self.out.push(0x07);
        }
        if !screen.title.is_empty() {
            self.out.extend_from_slice(b"\x1b]2;");
            self.out.extend_from_slice(&screen.title);
            self.out.push(0x07);
        }
        self.buffer(&screen.normal, screen.normal.top() - above);
        if screen.on_alternate {
            // Resizing treats the hidden screen by where its cursor was left.
            let (x, y) = (screen.normal.x.min(screen.normal.columns - 1), screen.normal.y);
            self.emit(format_args!("\x1b[{};{}f", y + 1, x + 1));
            self.out.extend_from_slice(b"\x1b[?1047h\x1b[f");
            self.buffer(&screen.alternate, 0);
        }
        self.modes();
        let reprint = self.reprint();
        if reprint.is_some_and(|(_, cell)| screen.drawing && matches!(cell.glyph, 0x60..=0x7e)) {
            // A letter that would come out as a line.
            self.cursor(reprint);
            self.graphics(false);
        } else {
            self.graphics(true);
            self.cursor(reprint);
        }
    }

    fn buffer(&mut self, buffer: &Buffer, first: usize) {
        // Scrolling may have moved the saved row off the screen since.
        let saved_row = buffer.top().saturating_add_signed(buffer.saved.y);
        let saved_row = saved_row.clamp(first, buffer.lines.len() - 1);
        // Where a fresh terminal has it, which then scrolls just the same.
        let untouched =
            saved_row == first && buffer.saved == Saved { y: buffer.saved.y, ..Saved::default() };
        let saved = (!untouched).then_some(saved_row);
        for (index, row) in buffer.lines.iter().enumerate().skip(first) {
            if saved == Some(index) {
                self.save(buffer.saved);
            }
            let x = self.row(row);
            match buffer.lines.get(index + 1) {
                Some(next) if next.wrapped => {
                    self.wrap(row, next, x, buffer, saved == Some(index + 1));
                }
                Some(_) => {
                    // A coloured pen would colour the new row.
                    self.style(Cell { bg: 0, ..self.pen });
                    self.out.extend_from_slice(b"\r\n");
                    if self.screen.guesses_wrapping() && x == buffer.columns {
                        // It would take the new row for a continuation.
                        self.out.extend_from_slice(b"\x1b[2K");
                    }
                }
                None => {}
            }
        }
        self.style(Cell::default());
        if buffer.tabs.iter().enumerate().any(|(x, tab)| *tab != (x % 8 == 0)) {
            self.out.extend_from_slice(b"\x1b[3g");
            for (x, _) in buffer.tabs.iter().enumerate().filter(|(_, tab)| **tab) {
                self.emit(format_args!("\x1b[{}G\x1bH", x + 1));
            }
        }
        if buffer.region != (0, buffer.rows - 1) {
            self.emit(format_args!("\x1b[{};{}r", buffer.region.0 + 1, buffer.region.1 + 1));
        }
    }
    /// Save the cursor on the row about to be drawn.
    fn save(&mut self, saved: Saved) {
        self.style(saved.pen);
        self.emit(format_args!("\x1b[{}G", saved.x + 1));
        let sets: [&[u8]; 3] = if saved.graphics {
            [b"\x1b(0", b"\x1b7", b"\x1b(B\r"]
        } else {
            [b"", b"\x1b7", b"\r"]
        };
        self.out.extend_from_slice(&sets.concat());
        self.style(Cell::default());
    }

    /// Returns the column the receiving cursor ends at.
    fn row(&mut self, row: &Row) -> usize {
        let cells = row.cells();
        let (mut x, mut gap) = (0, 0);
        while x < cells.len() {
            let cell = cells[x];
            if cell.is_empty() {
                let run = cells[x..].iter().take_while(|next| **next == cell).count();
                if cell.width() == 0 {
                    // The right half was drawn with the left one.
                    x += 1;
                    continue;
                }
                if cell.bg != 0 {
                    self.forward(&mut gap);
                    self.style(cell.style());
                    self.emit(format_args!("\x1b[{run}X"));
                }
                gap += run;
                x += run;
                continue;
            }
            self.forward(&mut gap);
            if cell.width() == 0 {
                // A lone combining mark must not join what was printed before.
                self.out.extend_from_slice(b"\x1b[m");
                self.pen = Cell { extra: self.pen.extra, ..Cell::default() };
            }
            self.style(cell.style());
            self.glyph(cell);
            x += cell.width().max(1);
        }
        x - gap
    }
    fn forward(&mut self, gap: &mut usize) {
        match std::mem::take(gap) {
            0 => {}
            1 => self.out.extend_from_slice(b"\x1b[C"),
            count => self.emit(format_args!("\x1b[{count}C")),
        }
    }
    fn glyph(&mut self, cell: Cell) {
        match u8::try_from(cell.glyph) {
            Ok(byte @ 0x20..=0x7e) => self.out.push(byte),
            _ => self.out.extend_from_slice(self.screen.glyph_text(cell.glyph).as_bytes()),
        }
    }

    /// Get to the next row the way a long line does, so that it stays one line
    /// when it is copied or the window is resized.
    /// With `now`, do so before anything is drawn there.
    fn wrap(&mut self, row: &Row, next: &Row, x: usize, buffer: &Buffer, now: bool) {
        let first = next.get(0);
        let skipped = x + 1 == buffer.columns && row.get(x) == Cell::default();
        let full = x == buffer.columns || (skipped && first.width() == 2);
        if !now && full && !first.is_empty() && first.width() > 0 && first.bg == 0 {
            // Its first character will wrap by itself.
            return;
        }
        self.style(Cell::default());
        if x < buffer.columns {
            self.emit(format_args!("\x1b[{}G ", buffer.columns));
        }
        self.out.push(b' ');
        if x < buffer.columns && buffer.rows > 1 {
            // Take back the space that got us across the edge.
            self.emit(format_args!("\x1b[A\x1b[{}G", buffer.columns));
            self.style(row.get(buffer.columns - 1).blank());
            self.out.extend_from_slice(b"\x1b[X\x1b[B");
            self.style(Cell::default());
        }
        self.out.push(b'\r');
        if first.is_empty() {
            self.out.extend_from_slice(b"\x1b[X");
        }
    }

    fn modes(&mut self) {
        let modes = &self.screen.modes;
        for (on, sequence) in [
            (modes.application_cursor, "\x1b[?1h"),
            (modes.application_keypad, "\x1b="),
            (modes.bracketed_paste, "\x1b[?2004h"),
            (modes.focus_events, "\x1b[?1004h"),
            (modes.reverse_wrap, "\x1b[?45h"),
            (!modes.wrap, "\x1b[?7l"),
            (modes.cursor_hidden, "\x1b[?25l"),
            (modes.cursor_blink, "\x1b[?12h"),
            (modes.newline, "\x1b[20h"),
            (modes.insert, "\x1b[4h"),
            (modes.origin, "\x1b[?6h"),
        ] {
            if on {
                self.out.extend_from_slice(sequence.as_bytes());
            }
        }
        for mode in [modes.mouse, modes.mouse_encoding] {
            if mode != 0 {
                self.emit(format_args!("\x1b[?{mode}h"));
            }
        }
        if modes.cursor_style != 0 {
            self.emit(format_args!("\x1b[{} q", modes.cursor_style));
        }
    }
    /// Choose the character sets. This may move the cursor when it is allowed to.
    fn graphics(&mut self, may_move: bool) {
        let screen = self.screen;
        // Restoring a saved cursor also restores the set it was saved with,
        // whatever is designated. The same trick gets us there.
        let differs = screen.drawing != screen.graphics[screen.shift];
        let restore = differs && may_move && screen.active().saved.graphics == screen.drawing;
        for (set, name) in b"()*+".iter().enumerate() {
            let on = if differs && !restore && set == screen.shift {
                screen.drawing
            } else {
                screen.graphics[set]
            };
            if on {
                self.out.extend_from_slice(&[0x1b, *name, b'0']);
            }
        }
        let shift: &[u8] = [b"".as_slice(), b"\x0e", b"\x1bn", b"\x1bo"][screen.shift];
        self.out.extend_from_slice(shift);
        if restore {
            self.out.extend_from_slice(b"\x1b8");
            self.pen = Cell { extra: self.pen.extra, ..screen.active().saved.pen };
        }
    }

    /// The cell to print again, if placing the cursor takes that, and its
    /// column. Only printing the last column leaves the cursor past the edge,
    /// and a combining mark that comes next must find its character.
    fn reprint(&self) -> Option<(usize, Cell)> {
        let buffer = self.screen.active();
        let row = buffer.row(buffer.y);
        let past_edge = || {
            let last = buffer.columns - 1;
            let half = row.get(last).is_empty() && row.get(last).width() == 0;
            (buffer.x > last).then(|| last - usize::from(half))
        };
        let x = self.screen.just_printed().or_else(past_edge)?;
        Some((x, row.get(x)))
    }
    fn cursor(&mut self, reprint: Option<(usize, Cell)>) {
        let screen = self.screen;
        let (buffer, origin) = (screen.active(), screen.modes.origin);
        let line = buffer.y + 1 - if origin { buffer.region.0.min(buffer.y) } else { 0 };
        let column = reprint.map_or(buffer.x, |(x, _)| x);
        self.emit(format_args!("\x1b[{line};{}f", column + 1));
        if let Some((_, cell)) = reprint {
            self.style(cell.style());
            if screen.modes.insert {
                // Printing will push the rest of the row back to where it is.
                self.emit(format_args!("\x1b[{}P", cell.width().max(1)));
            }
            if cell.is_empty() {
                self.out.push(b' ');
            } else {
                self.glyph(cell);
            }
            if screen.just_printed().is_none() {
                // Any sequence ends the time in which a mark would join it.
                let visible = if screen.modes.cursor_hidden { 'l' } else { 'h' };
                self.emit(format_args!("\x1b[?25{visible}"));
            }
        }
        self.style(screen.pen);
    }

    /// Switch the receiving terminal to the style of `to`.
    fn style(&mut self, to: Cell) {
        let from = std::mem::replace(&mut self.pen, to);
        if from == to {
            return;
        }
        let (old, new) =
            (self.screen.extras.get(from.extra.into()), self.screen.extras.get(to.extra.into()));
        if old.link != new.link {
            self.out.extend_from_slice(b"\x1b]8;");
            self.out.extend_from_slice(new.link.as_deref().unwrap_or(b";"));
            self.out.push(0x07);
        }
        let mut codes = Codes(Vec::new());
        let fresh = from.flags != to.flags || old.underline != new.underline;
        if fresh {
            codes.add(format_args!("0"));
            for (flag, code) in [
                (BOLD, 1),
                (DIM, 2),
                (ITALIC, 3),
                (BLINK, 5),
                (INVERSE, 7),
                (HIDDEN, 8),
                (STRIKE, 9),
                (OVERLINE, 53),
            ] {
                if to.flags & flag != 0 {
                    codes.add(format_args!("{code}"));
                }
            }
            match (to.flags & UNDERLINE) >> UNDERLINE_SHIFT {
                0 => {}
                1 => codes.add(format_args!("4")),
                style => codes.add(format_args!("4:{style}")),
            }
            if new.underline != 0 {
                codes.colour(58, new.underline);
            }
        }
        if to.fg != if fresh { 0 } else { from.fg } {
            codes.colour(30, to.fg);
        }
        if to.bg != if fresh { 0 } else { from.bg } {
            codes.colour(40, to.bg);
        }
        if !codes.0.is_empty() {
            self.out.extend_from_slice(b"\x1b[");
            self.out.extend_from_slice(&codes.0);
            self.out.push(b'm');
        }
    }
}

struct Codes(Vec<u8>);

impl Codes {
    fn add(&mut self, code: std::fmt::Arguments<'_>) {
        if !self.0.is_empty() {
            self.0.push(b';');
        }
        // Writing to memory cannot fail.
        let _ = self.0.write_fmt(code);
    }
    /// `base` is 30 or 40, or 58 for the underline, which has no short forms.
    fn colour(&mut self, base: u32, colour: u32) {
        let extended = if base == 58 { 58 } else { base + 8 };
        let value = colour & 0xff_ffff;
        match colour {
            0 => self.add(format_args!("{}", extended + 1)),
            _ if colour & RGB != 0 => self.add(format_args!(
                "{extended};2;{};{};{}",
                value >> 16,
                value >> 8 & 0xff,
                value & 0xff
            )),
            _ if value < 8 && base != 58 => self.add(format_args!("{}", base + value)),
            _ if value < 16 && base != 58 => self.add(format_args!("{}", base + 60 + value - 8)),
            _ => {
                debug_assert!(colour & PALETTE != 0);
                self.add(format_args!("{extended};5;{value}"));
            }
        }
    }
}
