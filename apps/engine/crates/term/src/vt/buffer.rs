//! A grid of rows with a cursor: the normal screen with its scrollback, or the
//! alternate one without.

use super::row::{Cell, Row};
use std::collections::VecDeque;

/// Rows the terminal in the app keeps above its screen. What it does with a
/// saved cursor depends on whether that many have been filled.
pub const SCROLLBACK: usize = 2000;

/// Memory for the scrollback, whatever is in it.
const MAX_ABOVE: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Saved {
    pub x: usize,
    /// Relative to the top of the screen. Negative once it scrolled away.
    pub y: isize,
    pub pen: Cell,
    pub graphics: bool,
}

pub struct Buffer {
    /// Scrollback, then exactly `rows` rows of screen. Empty while unused.
    pub lines: VecDeque<Row>,
    /// Rows to keep above the screen; `None` for the alternate screen.
    limit: Option<usize>,
    pub columns: usize,
    pub rows: usize,
    /// Equal to `columns` right after the last column was written: the next
    /// character wraps first.
    pub x: usize,
    pub y: usize,
    /// Scrolling region, inclusive.
    pub region: (usize, usize),
    pub saved: Saved,
    /// Columns with a tab stop.
    pub tabs: Vec<bool>,
    /// Stream offset of the action being applied.
    pub now: u64,
    /// Latest change of any row that was dropped.
    pub lost: u64,
    /// Memory the rows above the screen take. All of them are packed.
    above: usize,
    scratch: Vec<u8>,
}

impl Buffer {
    pub fn new(columns: usize, rows: usize, history: Option<usize>) -> Self {
        let mut buffer = Self {
            lines: VecDeque::new(),
            limit: history,
            columns,
            rows,
            x: 0,
            y: 0,
            region: (0, rows - 1),
            saved: Saved::default(),
            tabs: vec![false; columns],
            now: 0,
            lost: 0,
            above: 0,
            scratch: Vec::new(),
        };
        buffer.set_tabs_from(0);
        buffer
    }
    pub fn fill(&mut self, blank: Cell) {
        if self.lines.is_empty() {
            self.lines.extend((0..self.rows).map(|_| Row::blank(self.columns, blank, false)));
        }
    }
    /// Empty again, as when the alternate screen is left.
    pub fn clear(&mut self) {
        *self = Self { now: self.now, ..Self::new(self.columns, self.rows, self.limit) };
    }
    pub fn history(&self) -> usize {
        self.limit.unwrap_or(0)
    }

    /// Index of the first row on screen.
    pub fn top(&self) -> usize {
        self.lines.len().saturating_sub(self.rows)
    }
    pub fn row(&self, y: usize) -> &Row {
        &self.lines[self.top() + y]
    }
    pub fn row_mut(&mut self, y: usize) -> &mut Row {
        let index = self.top() + y;
        &mut self.lines[index]
    }
    /// Apply `change` to a row and note when its text changed.
    pub fn edit(&mut self, y: usize, change: impl FnOnce(&mut Row) -> bool) {
        let now = self.now;
        let row = self.row_mut(y);
        if change(row) {
            row.stamp = now;
        }
    }

    pub fn in_region(&self) -> bool {
        (self.region.0..=self.region.1).contains(&self.y)
    }

    /// Move the region up one row. The row that leaves the top becomes history.
    pub fn scroll(&mut self, blank: Cell, wrapped: bool) {
        let (first, last) = self.region;
        let new = Row::blank(self.columns, blank, wrapped);
        let top = self.top();
        if first > 0 {
            self.lines.remove(top + first);
            self.lines.insert(top + last, new);
            return;
        }
        if top < SCROLLBACK && self.limit.is_some() {
            self.saved.y -= 1;
        }
        if last == self.rows - 1 {
            self.lines.push_back(new);
        } else {
            self.lines.insert(top + last + 1, new);
        }
        if self.limit.is_some() {
            let storage = self.settle(top);
            self.lines[top + self.rows].reuse(storage);
        }
        self.trim();
    }
    /// Delete rows at `from` within the region and add blank ones at its end,
    /// or the reverse. Nothing enters the scrollback.
    pub fn shift(&mut self, from: usize, count: usize, down: bool, blank: Cell) {
        let (top, last) = (self.top(), self.region.1);
        for _ in 0..count.min(last + 1 - from) {
            let (out, into) = if down { (last, from) } else { (from, last) };
            self.lines.remove(top + out);
            self.lines.insert(top + into, Row::blank(self.columns, blank, false));
        }
        self.start_line();
    }
    /// What the very first row continued is gone.
    fn start_line(&mut self) {
        if let Some(first) = self.lines.front_mut() {
            first.wrapped = false;
        }
    }
    /// Change cells in a way that does not count as a change of the text.
    pub fn each_cell(&mut self, mut change: impl FnMut(&mut Cell)) {
        let top = self.top();
        self.above = 0;
        for index in 0..self.lines.len() {
            self.lines[index].open().iter_mut().for_each(&mut change);
            if index < top {
                self.settle(index);
            }
        }
    }
    pub fn drop_scrollback(&mut self) {
        while self.top() > 0 {
            self.drop_first();
        }
    }
    /// Account for a row that is above the screen now.
    fn settle(&mut self, index: usize) -> Vec<Cell> {
        let row = &mut self.lines[index];
        let storage = row.pack(&mut self.scratch);
        self.above += row.weight();
        storage
    }
    fn trim(&mut self) {
        while self.top() > self.history() || (self.above > MAX_ABOVE && self.top() > 0) {
            self.drop_first();
        }
    }
    fn drop_first(&mut self) {
        if let Some(row) = self.lines.pop_front() {
            self.above = self.above.saturating_sub(row.weight());
            self.lost = self.lost.max(row.stamp);
        }
        self.start_line();
    }

    pub fn next_tab(&self, x: usize) -> usize {
        (x + 1..self.columns).find(|x| self.tabs[*x]).unwrap_or(self.columns - 1)
    }
    pub fn previous_tab(&self, x: usize) -> usize {
        (0..x.min(self.columns)).rev().find(|x| self.tabs[*x]).unwrap_or(0)
    }
    fn set_tabs_from(&mut self, start: usize) {
        for x in (start..self.columns).step_by(8) {
            self.tabs[x] = true;
        }
    }

    /// Change the size the way xterm.js does, including which rows it takes
    /// from where: the cursor must end up where the program believes it is.
    /// `grow_down` is its behaviour for ConPTY, which redraws from its own copy.
    pub fn resize(&mut self, columns: usize, rows: usize, reflow: bool, grow_down: bool) {
        let old_columns = self.columns;
        let blank = || Row::blank(columns, Cell::default(), false);
        let mut saved = self.saved.y + self.top() as isize;
        if !self.lines.is_empty() {
            let mut top = self.top();
            for _ in self.rows..rows {
                // Bring a row back from the scrollback if the cursor is at the
                // bottom, otherwise there is room below it.
                let at_bottom = self.lines.len() <= top + self.y + 1;
                if !grow_down && top > 0 && at_bottom {
                    top -= 1;
                    self.y += 1;
                } else {
                    self.lines.push_back(blank());
                }
            }
            for _ in rows..self.rows {
                if self.lines.len() > top + self.y + 1 {
                    self.lines.pop_back();
                } else {
                    top += 1;
                    self.y = self.y.saturating_sub(1);
                }
            }
            self.x = self.x.min(columns - 1);
            self.y = self.y.min(rows - 1);
            self.saved.x = self.saved.x.min(columns - 1);
        }
        self.rows = rows;
        self.columns = columns;
        self.region = (0, rows - 1);
        if self.limit.is_none() {
            saved = (saved - self.top() as isize).max(0);
            self.trim();
        } else if reflow && columns != old_columns && !self.lines.is_empty() {
            if columns > old_columns {
                self.unwrap(old_columns, &mut saved);
            } else {
                self.rewrap(old_columns, &mut saved);
            }
        }
        if columns < old_columns {
            for row in &mut self.lines {
                if row.cells().len() > columns {
                    let cells = row.open();
                    cells.truncate(columns);
                    if let Some(last) = cells.last_mut().filter(|cell| cell.width() == 2) {
                        *last = Cell::default();
                    }
                }
            }
        }
        self.above = 0;
        if self.limit.is_some() {
            (0..self.top()).for_each(|index| drop(self.settle(index)));
        }
        self.saved.y = (saved - self.top() as isize).min(rows as isize - 1);
        self.trim();
        self.tabs.resize(columns, false);
        self.set_tabs_from(self.previous_tab(columns));
    }

    /// The line with the cursor is left alone: the program redraws it itself.
    fn holds_cursor(&self, start: usize, end: usize, top: usize) -> bool {
        (start..end).contains(&(top + self.y))
    }

    /// Wider: pull continuation rows up.
    fn unwrap(&mut self, old_columns: usize, saved: &mut isize) {
        let mut top = self.top();
        let mut old: Vec<Row> = std::mem::take(&mut self.lines).into();
        let mut kept = VecDeque::with_capacity(old.len());
        let mut removed = 0;
        let mut start = 0;
        while start < old.len() {
            let end = start + 1 + old[start + 1..].iter().take_while(|row| row.wrapped).count();
            if end - start > 1 && !self.holds_cursor(start, end, top) {
                let mut new = layout(&mut old[start..end], old_columns, self.columns);
                while new.len() > 1 && new.last().is_some_and(|row| row.content() == 0) {
                    new.pop();
                }
                removed += (end - start) - new.len();
                kept.extend(new);
            } else {
                kept.extend(old[start..end].iter_mut().map(std::mem::take));
            }
            start = end;
        }
        self.lines = kept;
        for _ in 0..removed {
            if top > 0 {
                top -= 1;
            } else {
                self.y = self.y.saturating_sub(1);
                if self.lines.len() < self.rows {
                    self.lines.push_back(Row::default());
                }
            }
        }
        *saved = (*saved - removed as isize).max(0);
    }

    /// Narrower: spread long lines over more rows, last line first.
    fn rewrap(&mut self, old_columns: usize, saved: &mut isize) {
        let mut top = self.top();
        // Each row with the rows to insert after it.
        let mut slots: Vec<(Row, Vec<Row>)> =
            std::mem::take(&mut self.lines).into_iter().map(|row| (row, Vec::new())).collect();
        // Rows given up at the bottom to make room. Like xterm.js, still spread
        // those over several rows, of which then only the first is missing.
        let mut kept = slots.len();
        let mut inserted = 0;
        let mut end = slots.len();
        while end > 0 {
            let start = slots[..end].iter().rposition(|(row, _)| !row.wrapped).unwrap_or(0);
            let group = start..end;
            end = start;
            let fits = group.len() == 1 && slots[start].0.content() <= self.columns;
            if fits || self.holds_cursor(group.start, group.end, top) {
                continue;
            }
            let mut rows: Vec<Row> =
                slots[group.clone()].iter_mut().map(|(row, _)| std::mem::take(row)).collect();
            let mut new = layout(&mut rows, old_columns, self.columns);
            if let (true, Some(old), Some(last)) =
                (new.len() == rows.len(), rows.last(), new.last_mut())
            {
                // A coloured rest of the line stays where it was.
                for x in last.content() + 1..old.cells().len().min(self.columns) {
                    last.set(x, old.get(x));
                }
            }
            let mut new = new.into_iter();
            for (row, _) in &mut slots[group.clone()] {
                *row = new.next().unwrap_or_default();
            }
            let extra: Vec<Row> = new.collect();
            let added = extra.len();
            slots[group.end - 1].1 = extra;
            inserted += added;
            for _ in 0..added {
                if top == 0 && self.y < self.rows - 1 {
                    self.y += 1;
                    kept -= 1;
                } else if top + self.rows < kept + inserted {
                    top += 1;
                }
            }
            *saved = (*saved + added as isize).min((top + self.rows) as isize - 1);
        }
        for (index, (row, extra)) in slots.into_iter().enumerate() {
            self.lines.extend((index < kept).then_some(row));
            self.lines.extend(extra);
        }
        let missing = self.rows.saturating_sub(self.lines.len());
        self.lines.extend((0..missing).map(|_| Row::default()));
    }
}

/// Lay one wrapped line out again, on at least one row.
fn layout(rows: &mut [Row], old_columns: usize, columns: usize) -> Vec<Row> {
    for row in &mut *rows {
        row.open();
    }
    let mut cells = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let used = match rows.get(index + 1) {
            None => row.content(),
            // The last column was left empty because a wide character came next.
            Some(next) if next.get(0).width() == 2 && is_gap(row.get(old_columns - 1)) => {
                old_columns - 1
            }
            Some(_) => old_columns,
        };
        cells.extend((0..used).map(|x| row.get(x)));
    }
    let stamp = rows.iter().map(|row| row.stamp).max().unwrap_or(0);
    let mut new = Vec::with_capacity(cells.len() / columns + 1);
    let mut from = 0;
    while from < cells.len() {
        let mut to = (from + columns).min(cells.len());
        if to < cells.len() && cells[to - 1].width() == 2 {
            to -= 1;
        }
        let mut part = cells[from..to].to_vec();
        while part.last() == Some(&Cell::default()) {
            part.pop();
        }
        new.push(Row::from_cells(part, from > 0 || rows[0].wrapped, stamp));
        from = to;
    }
    if new.is_empty() {
        new.push(Row::from_cells(Vec::new(), rows[0].wrapped, stamp));
    }
    new
}

fn is_gap(cell: Cell) -> bool {
    cell.is_empty() && cell.width() == 1
}
