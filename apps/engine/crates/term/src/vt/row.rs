//! One line of cells.

use std::borrow::Cow;

/// A character cell, 16 bytes. The default is an empty cell, which is not the
/// same as a space: empty cells are not copied and do not survive a reflow.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Cell {
    /// 0 when empty, a character, or [`CLUSTER`] with an index into the
    /// screen's table of characters that carry combining marks.
    pub glyph: u32,
    pub fg: u32,
    pub bg: u32,
    pub flags: u16,
    /// Index into the screen's table of links and underline colours. 0 is none.
    pub extra: u16,
}

pub const CLUSTER: u32 = 1 << 31;

/// Colours: 0 is the default, otherwise one of these with a value.
pub const PALETTE: u32 = 1 << 24;
pub const RGB: u32 = 1 << 25;

pub const BOLD: u16 = 1;
pub const DIM: u16 = 1 << 1;
pub const ITALIC: u16 = 1 << 2;
pub const BLINK: u16 = 1 << 3;
pub const INVERSE: u16 = 1 << 4;
pub const HIDDEN: u16 = 1 << 5;
pub const STRIKE: u16 = 1 << 6;
pub const OVERLINE: u16 = 1 << 7;
/// Underline style, 0 to 5, in three bits.
pub const UNDERLINE_SHIFT: u16 = 8;
pub const UNDERLINE: u16 = 7 << UNDERLINE_SHIFT;
/// Two columns wide; the next cell is its [`TAIL`].
pub const WIDE: u16 = 1 << 11;
/// Takes no column of its own: the right half of a wide character, or a
/// combining mark that had nothing to combine with.
pub const TAIL: u16 = 1 << 12;
const WIDTH: u16 = WIDE | TAIL;

impl Cell {
    /// The same look without content, to be used as a pen.
    pub fn style(self) -> Self {
        Self { glyph: 0, flags: self.flags & !WIDTH, ..self }
    }
    pub fn width(self) -> usize {
        match self.flags & WIDTH {
            0 => 1,
            WIDE => 2,
            _ => 0,
        }
    }
    pub fn is_empty(self) -> bool {
        self.glyph == 0
    }
    /// What erasing leaves behind: only the background.
    pub fn blank(self) -> Self {
        Self { bg: self.bg, ..Self::default() }
    }
}

/// Cells after the last stored one are empty.
#[derive(Clone, Debug, Default)]
pub struct Row {
    cells: Cells,
    /// Continues the row above; there was no line break between them.
    pub wrapped: bool,
    /// Stream offset of the last visible change, 0 if never touched.
    pub stamp: u64,
}

#[derive(Clone, Debug)]
enum Cells {
    Open(Vec<Cell>),
    /// A row that has left the screen, in a tenth of the space. See [`pack`].
    Packed(Box<[u8]>),
}

impl Default for Cells {
    fn default() -> Self {
        Self::Open(Vec::new())
    }
}

impl Row {
    pub fn blank(columns: usize, cell: Cell, wrapped: bool) -> Self {
        let cells = if cell == Cell::default() { Vec::new() } else { vec![cell; columns] };
        Self::from_cells(cells, wrapped, 0)
    }
    pub fn from_cells(cells: Vec<Cell>, wrapped: bool, stamp: u64) -> Self {
        Self { cells: Cells::Open(cells), wrapped, stamp }
    }
    pub fn cells(&self) -> Cow<'_, [Cell]> {
        match &self.cells {
            Cells::Open(cells) => cells.into(),
            Cells::Packed(packed) => unpack(packed).into(),
        }
    }
    /// The cells to change.
    pub fn open(&mut self) -> &mut Vec<Cell> {
        if let Cells::Packed(packed) = &self.cells {
            self.cells = Cells::Open(unpack(packed));
        }
        match &mut self.cells {
            Cells::Open(cells) => cells,
            Cells::Packed(_) => unreachable!("it was unpacked just above"),
        }
    }
    /// Take less space from now on. `scratch` is only there to be reused.
    /// Returns what the cells were stored in, emptied.
    pub fn pack(&mut self, scratch: &mut Vec<u8>) -> Vec<Cell> {
        let Cells::Open(cells) = &mut self.cells else { return Vec::new() };
        let mut cells = std::mem::take(cells);
        scratch.clear();
        pack(&cells, scratch);
        self.cells = Cells::Packed(scratch.as_slice().into());
        cells.clear();
        cells
    }
    /// Use this for the cells of a blank row, instead of new memory.
    pub fn reuse(&mut self, storage: Vec<Cell>) {
        if let Cells::Open(cells) = &mut self.cells
            && cells.capacity() == 0
        {
            *cells = storage;
        }
    }
    /// Memory it takes.
    pub fn weight(&self) -> usize {
        size_of::<Self>()
            + match &self.cells {
                Cells::Open(cells) => cells.capacity() * size_of::<Cell>(),
                Cells::Packed(packed) => packed.len(),
            }
    }
    pub fn get(&self, x: usize) -> Cell {
        self.cells().get(x).copied().unwrap_or_default()
    }
    /// Columns up to the last character. Coloured emptiness does not count.
    pub fn content(&self) -> usize {
        let cells = self.cells();
        let last = cells.iter().rposition(|cell| !cell.is_empty());
        last.map_or(0, |x| x + cells[x].width())
    }

    /// Whether the cell changed.
    pub fn set(&mut self, x: usize, cell: Cell) -> bool {
        let cells = self.open();
        match cells.get_mut(x) {
            Some(old) => std::mem::replace(old, cell) != cell,
            None if cell == Cell::default() => false,
            None => {
                cells.resize(x, Cell::default());
                cells.push(cell);
                true
            }
        }
    }
    /// Write ASCII from `x` on. The caller made sure that it fits.
    pub fn write(&mut self, x: usize, text: &[u8], pen: Cell, columns: usize) -> bool {
        let cells = self.open();
        if cells.len() < x {
            cells.resize(x, Cell::default());
        }
        let covered = (cells.len() - x).min(text.len());
        let (over, beyond) = text.split_at(covered);
        let mut changed = !beyond.is_empty();
        for (cell, byte) in cells[x..].iter_mut().zip(over) {
            let new = Cell { glyph: u32::from(*byte), ..pen };
            changed |= *cell != new;
            *cell = new;
        }
        if cells.capacity() < x + text.len() {
            // Grow once per row instead of doubling.
            cells.reserve_exact(columns.max(x + text.len()) - cells.len());
        }
        cells.extend(beyond.iter().map(|byte| Cell { glyph: u32::from(*byte), ..pen }));
        changed
    }

    /// Whichever half of a wide character is left at `x` loses its partner.
    fn split_at(&mut self, x: usize, blank: Cell) {
        if x > 0 && self.get(x - 1).width() == 2 {
            self.set(x - 1, blank);
            self.set(x, blank);
        }
    }

    pub fn erase(&mut self, from: usize, to: usize, columns: usize, blank: Cell) -> bool {
        let to = to.min(columns);
        if from >= to {
            return false;
        }
        self.split_at(from, blank);
        if to < columns {
            self.split_at(to, blank);
        }
        let cells = self.open();
        let changed = cells.iter().take(to).skip(from).any(|cell| !cell.is_empty());
        if blank == Cell::default() {
            if to >= cells.len() {
                cells.truncate(from);
            } else {
                cells[from..to].fill(blank);
            }
        } else {
            if cells.len() < to {
                cells.resize(to, Cell::default());
            }
            cells[from..to].fill(blank);
        }
        changed
    }

    /// Shift the rest of the row right by `count`.
    pub fn insert(&mut self, x: usize, count: usize, columns: usize, blank: Cell) -> bool {
        if x > 0 && self.get(x - 1).width() == 2 {
            // The right half moves on, empty but with its own background.
            self.set(x - 1, blank);
            self.set(x, self.get(x).blank());
        }
        let count = count.min(columns - x);
        let cells = self.open();
        if cells.len() < x && blank != Cell::default() {
            cells.resize(x, Cell::default());
        }
        if cells.len() >= x {
            cells.splice(x..x, std::iter::repeat_n(blank, count));
            cells.truncate(columns);
        }
        if self.get(columns - 1).width() == 2 {
            self.set(columns - 1, blank);
        }
        true
    }

    /// Shift the rest of the row left by `count`.
    pub fn delete(&mut self, x: usize, count: usize, columns: usize, blank: Cell) -> bool {
        self.split_at(x, blank);
        let count = count.min(columns - x);
        self.split_at(x + count, blank);
        let cells = self.open();
        let end = (x + count).min(cells.len());
        if x < end {
            cells.drain(x..end);
        }
        if blank != Cell::default() {
            cells.resize(columns - count, Cell::default());
            cells.resize(columns, blank);
        }
        true
    }
}

/// Runs of cells that look the same: a count with the two flags below, the look
/// unless it is the default, and the characters as one byte or four each.
fn pack(cells: &[Cell], packed: &mut Vec<u8>) {
    let small = |cell: &Cell| cell.glyph < 256 && cell.flags & WIDTH == 0;
    for run in cells.chunk_by(|a, b| a.style() == b.style() && small(a) == small(b)) {
        for run in run.chunks(usize::from(COUNT)) {
            let (look, small) = (run[0].style(), small(&run[0]));
            let mut count = run.len() as u16;
            if look != Cell::default() {
                count |= STYLED;
            }
            if small {
                count |= SMALL;
            }
            packed.extend(count.to_le_bytes());
            if look != Cell::default() {
                packed.extend(look.fg.to_le_bytes());
                packed.extend(look.bg.to_le_bytes());
                packed.extend(look.flags.to_le_bytes());
                packed.extend(look.extra.to_le_bytes());
            }
            if small {
                packed.extend(run.iter().map(|cell| cell.glyph as u8));
            } else {
                // Characters leave the bits free that say how wide they are.
                let whole = |cell: &Cell| cell.glyph | u32::from(cell.flags & WIDTH) << WIDTH_AT;
                packed.extend(run.iter().flat_map(|cell| whole(cell).to_le_bytes()));
            }
        }
    }
}
const STYLED: u16 = 1 << 15;
const SMALL: u16 = 1 << 14;
const COUNT: u16 = SMALL - 1;
/// Moves `WIDE` and `TAIL` to just below `CLUSTER`.
const WIDTH_AT: u32 = 18;

fn unpack(packed: &[u8]) -> Vec<Cell> {
    let mut cells = Vec::with_capacity(packed.len());
    let mut rest = packed;
    while let Some((head, after)) = rest.split_first_chunk() {
        let head = u16::from_le_bytes(*head);
        let count = usize::from(head & COUNT);
        rest = after;
        let mut look = Cell::default();
        if head & STYLED != 0
            && let Some(([a, b, c, d, e, f, g, h, i, j, k, l], after)) = rest.split_first_chunk()
        {
            look.fg = u32::from_le_bytes([*a, *b, *c, *d]);
            look.bg = u32::from_le_bytes([*e, *f, *g, *h]);
            look.flags = u16::from_le_bytes([*i, *j]);
            look.extra = u16::from_le_bytes([*k, *l]);
            rest = after;
        }
        let size = if head & SMALL != 0 { count } else { count * 4 };
        let (glyphs, after) = rest.split_at(size.min(rest.len()));
        rest = after;
        if head & SMALL != 0 {
            cells.extend(glyphs.iter().map(|glyph| Cell { glyph: u32::from(*glyph), ..look }));
        } else {
            cells.extend(glyphs.as_chunks().0.iter().map(|glyph| {
                let whole = u32::from_le_bytes(*glyph);
                let width = u32::from(WIDTH) << WIDTH_AT;
                let flags = look.flags | ((whole & width) >> WIDTH_AT) as u16;
                Cell { glyph: whole & !width, flags, ..look }
            }));
        }
    }
    cells
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_packed_row_is_the_same_row_in_less_space() {
        let look =
            Cell { fg: PALETTE | 3, bg: RGB | 9, flags: BOLD | UNDERLINE, extra: 7, glyph: 0 };
        let mut cells = row("plain é 日本 ... text").cells().into_owned();
        cells.extend([look, Cell { glyph: CLUSTER | 0xffff, ..look }, Cell::default()]);
        cells.push(Cell { glyph: 0x10_ffff, flags: look.flags | WIDE, ..look });
        cells.push(Cell { flags: look.flags | TAIL, ..look });
        cells.push(Cell { glyph: CLUSTER | 1, flags: TAIL, ..Cell::default() });
        for from in 0..cells.len() {
            let part = &cells[from..];
            let mut packed = Row::from_cells(part.to_vec(), true, 5);
            let storage = packed.pack(&mut Vec::new());
            assert!(storage.is_empty() && storage.capacity() >= part.len());
            assert_eq!(&*packed.cells(), part);
            assert_eq!(packed.content(), Row::from_cells(part.to_vec(), true, 5).content());
            assert_eq!(packed.open(), part);
        }
        let line = "x".repeat(100);
        let mut row = row(&line);
        row.pack(&mut Vec::new());
        assert!(row.weight() < 150, "{}", row.weight());
        // Too long for one run, if there ever were so wide a window.
        let long = vec![Cell { glyph: 65, ..Cell::default() }; 40_000];
        let mut packed = Row::from_cells(long.clone(), false, 0);
        packed.pack(&mut Vec::new());
        assert_eq!(&*packed.cells(), long);
    }

    fn row(text: &str) -> Row {
        let mut row = Row::default();
        let mut x = 0;
        for c in text.chars() {
            let wide = super::super::width::width(c) == 2;
            let flags = if wide { WIDE } else { 0 };
            row.set(
                x,
                Cell { glyph: if c == '.' { 0 } else { c.into() }, flags, ..Cell::default() },
            );
            x += 1;
            if wide {
                row.set(x, Cell { flags: TAIL, ..Cell::default() });
                x += 1;
            }
        }
        row
    }
    fn text(row: &Row) -> String {
        let shown = |cell: &Cell| match cell.glyph {
            0 => '.',
            glyph => char::from_u32(glyph).unwrap(),
        };
        let cells: String = row.cells().iter().filter(|cell| cell.width() > 0).map(shown).collect();
        cells.trim_end_matches('.').to_owned()
    }

    #[test]
    fn edits_never_leave_half_a_wide_character() {
        let edit = |change: &dyn Fn(&mut Row) -> bool| {
            let mut row = row("a日b本c");
            change(&mut row);
            for x in 0..8 {
                let (this, next) = (row.get(x), row.get(x + 1));
                assert_eq!(this.width() == 2, next.width() == 0, "{row:?}");
            }
            text(&row)
        };
        let blank = Cell::default();
        assert_eq!(edit(&|row| row.erase(2, 4, 8, blank)), "a...本c");
        assert_eq!(edit(&|row| row.erase(0, 5, 8, blank)), "......c");
        assert_eq!(edit(&|row| row.erase(3, 99, 8, blank)), "a日");
        assert_eq!(edit(&|row| row.insert(2, 1, 7, blank)), "a...b本");
        assert_eq!(edit(&|row| row.insert(1, 3, 8, blank)), "a...日b");
        assert_eq!(edit(&|row| row.delete(1, 1, 8, blank)), "a.b本c");
        assert_eq!(edit(&|row| row.delete(0, 99, 8, blank)), "");
    }

    #[test]
    fn a_coloured_blank_fills_up_to_the_edge() {
        let mut row = row("ab");
        let red = Cell { bg: PALETTE | 1, ..Cell::default() };
        assert!(row.erase(1, 4, 6, red));
        assert_eq!((row.cells().len(), row.get(3), row.content()), (4, red, 1));
        row.delete(0, 1, 6, red);
        assert_eq!((row.cells().len(), row.get(5), row.get(3)), (6, red, Cell::default()));
        assert!(!row.erase(0, 6, 6, red), "only the colour of nothing changed");
    }
}
