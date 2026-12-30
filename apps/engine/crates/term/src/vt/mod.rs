//! What a terminal shows, computed from its output.
//!
//! `vt100` was considered. It drops scrollback, links, underline styles, line
//! drawing and tab stops from its snapshots, and cuts lines on resize instead
//! of reflowing them, so a restored view would differ from the original. This
//! one follows xterm.js, which is what the app draws with, action by action.

mod buffer;
mod parser;
mod row;
mod screen;
mod snapshot;
mod text;
mod width;

#[cfg(test)]
mod tests;

pub use buffer::SCROLLBACK;
pub use parser::{Act, Csi, Parser};
pub use screen::{Conpty, Query, Screen};
pub use text::{Position, View};

use serde::{Deserialize, Serialize};

/// Dimensions in character cells.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Size {
    pub cols: u16,
    pub rows: u16,
}

impl Size {
    /// `None` outside what the app and every pseudo terminal can handle.
    pub fn new(cols: u16, rows: u16) -> Option<Self> {
        ((2..=500).contains(&cols) && (1..=300).contains(&rows)).then_some(Self { cols, rows })
    }
}

impl Default for Size {
    fn default() -> Self {
        Self { cols: 80, rows: 24 }
    }
}
