//! A terminal's recent output, and the screen it adds up to.
//!
//! Output is kept as it came, because that is what a view that was away for a
//! moment needs. It is only interpreted when something asks what is on screen,
//! or just before it is dropped from here. A terminal nobody looks at that
//! prints a few pages therefore costs the bytes it printed and nothing else.

use crate::{Conpty, Screen, Size};
use bytes::Bytes;
use std::collections::VecDeque;

/// Raw output to keep. Views that miss more than this start from a snapshot.
pub const RAW: usize = 256 * 1024;
/// Changes of size to keep along with it.
const SIZES: usize = 256;
/// Enough for any real screen; the oldest scrollback gives way.
const SNAPSHOT: usize = 4 * 1024 * 1024;

pub struct History {
    raw: VecDeque<u8>,
    /// Offset of the first byte in `raw`.
    start: u64,
    /// Every size there was and the offset from which on it applied. Never
    /// empty. Each reader goes through all of them, because where a line ends up
    /// depends on the sizes in between, too.
    sizes: VecDeque<(u64, Size)>,
    /// How many were dropped from the front of `sizes`.
    dropped: u64,
    /// Behind the output by any amount. Without one, `raw` starts at 0.
    screen: Option<Box<Screen>>,
    /// How many sizes the screen has had.
    screen_sizes: u64,
    rows_kept: usize,
    conpty: Option<Conpty>,
}

/// How far a view has got.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Place {
    /// It has all output before this offset.
    pub at: u64,
    /// It has had this many sizes.
    pub sizes: u64,
}

/// What a view needs next.
pub enum Next {
    /// Nothing, it has everything.
    Current,
    /// Another size, before anything else.
    Size(Size),
    /// Continue with these bytes, which were printed at this size.
    Output { data: Bytes, size: Size },
    /// What it missed is not kept any more. It needs a [`Snapshot`].
    Gone,
}

/// Draws the screen as it is at `place`.
pub struct Snapshot {
    pub place: Place,
    pub data: Bytes,
    pub size: Size,
}

impl History {
    pub fn new(size: Size, rows_kept: usize, conpty: Option<Conpty>) -> Self {
        Self {
            raw: VecDeque::new(),
            start: 0,
            sizes: VecDeque::from([(0, size)]),
            dropped: 0,
            screen: None,
            screen_sizes: 1,
            rows_kept,
            conpty,
        }
    }

    /// Offset after the last byte.
    pub fn end(&self) -> u64 {
        self.start + self.raw.len() as u64
    }
    pub fn size(&self) -> Size {
        self.sizes.back().map_or_else(Size::default, |(_, size)| *size)
    }

    pub fn push(&mut self, bytes: &[u8]) {
        let excess = (self.raw.len() + bytes.len()).saturating_sub(RAW);
        if excess > 0 {
            // Interpret in larger steps than are dropped.
            let step = excess.max(RAW / 4).min(self.raw.len());
            self.catch_up(self.start + step as u64);
            self.raw.drain(..step);
            self.start += step as u64;
            // The one in force at the start stays.
            while self.sizes.get(1).is_some_and(|(at, _)| *at <= self.start) {
                self.drop_size();
            }
        }
        self.raw.extend(bytes);
    }

    pub fn resize(&mut self, size: Size) {
        if self.size() == size {
            return;
        }
        self.sizes.push_back((self.end(), size));
        if self.sizes.len() > SIZES {
            // Views that far back will need a snapshot.
            if let Some((at, _)) = self.sizes.get(1).copied() {
                self.catch_up(at);
            }
            self.drop_size();
        }
    }
    /// The screen must have had it.
    fn drop_size(&mut self) {
        self.sizes.pop_front();
        self.dropped += 1;
    }

    /// Interpret output up to the absolute offset `to`.
    fn catch_up(&mut self, to: u64) {
        let screen = self.screen.get_or_insert_with(|| {
            let size = self.sizes.front().map_or_else(Size::default, |(_, size)| *size);
            Box::new(Screen::new(size, self.rows_kept, self.conpty))
        });
        loop {
            let at = screen.at();
            let next = self.sizes.get((self.screen_sizes - self.dropped) as usize);
            match next {
                Some((from, size)) if *from <= at => {
                    screen.resize(*size);
                    self.screen_sizes += 1;
                    continue;
                }
                _ if at >= to => return,
                _ => {}
            }
            let until = next.map_or(to, |(from, _)| to.min(*from));
            let range = (at - self.start) as usize..(until - self.start) as usize;
            let (front, back) = slices(&self.raw, range);
            screen.feed(front);
            screen.feed(back);
        }
    }

    /// The screen after everything that was printed.
    pub fn screen(&mut self) -> &Screen {
        self.screen_at(self.end())
    }
    /// The screen when the output had reached `at`, which must not lie before
    /// an offset asked for earlier.
    pub fn screen_at(&mut self, at: u64) -> &Screen {
        self.catch_up(at);
        let Self { screen, rows_kept, conpty, .. } = self;
        screen.get_or_insert_with(|| Box::new(Screen::new(Size::default(), *rows_kept, *conpty)))
    }

    /// Where a view is that has drawn everything before `at`.
    pub fn place(&self, at: u64) -> Place {
        let had = self.sizes.iter().take_while(|(from, _)| *from <= at).count();
        // If the last one applied from right there, it may not know that yet.
        // Hearing it twice does no harm.
        let unsure = had > 0 && self.sizes[had - 1].0 == at;
        Place { at, sizes: self.dropped + had as u64 - u64::from(unsure) }
    }

    /// The next piece for a view, at most `limit` bytes of output.
    pub fn next(&self, Place { at, sizes }: Place, limit: usize) -> Next {
        let end = self.end();
        if at < self.start || at > end || sizes < self.dropped {
            return Next::Gone;
        }
        let had = (sizes - self.dropped) as usize;
        let next = self.sizes.get(had);
        let size = match (next, had.checked_sub(1).and_then(|last| self.sizes.get(last))) {
            (Some((from, size)), _) if *from <= at => return Next::Size(*size),
            (_, Some((_, size))) => *size,
            _ => return Next::Gone,
        };
        let until = next.map_or(end, |(from, _)| *from).min(at + limit as u64);
        if until == at {
            return Next::Current;
        }
        let range = (at - self.start) as usize..(until - self.start) as usize;
        let (front, back) = slices(&self.raw, range);
        let data = if back.is_empty() {
            Bytes::copy_from_slice(front)
        } else {
            [front, back].concat().into()
        };
        Next::Output { data, size }
    }

    pub fn snapshot(&mut self) -> Snapshot {
        let start = self.start;
        let screen = self.screen();
        let mut data = screen.snapshot(SNAPSHOT);
        let size = screen.size();
        // Continue from the start of a sequence that is still incomplete.
        let mut at = screen.settled();
        if at < start {
            // Its start is gone, so it is a string of absurd length. Open one
            // that means nothing, for the rest of it to end.
            data.extend_from_slice(b"\x1b]9999;");
            at = self.end();
        }
        Snapshot { place: Place { at, sizes: self.screen_sizes }, data: data.into(), size }
    }

    /// Memory it takes, roughly.
    #[cfg(test)]
    pub fn weight(&self) -> usize {
        self.raw.capacity() + self.screen.as_ref().map_or(0, |screen| screen.weight())
    }

    /// Raw output from `from` on, or from as far back as it goes.
    pub fn since(&self, from: u64) -> Vec<u8> {
        let skip = from.saturating_sub(self.start).min(self.raw.len() as u64) as usize;
        self.raw.range(skip..).copied().collect()
    }
}

fn slices(raw: &VecDeque<u8>, range: std::ops::Range<usize>) -> (&[u8], &[u8]) {
    let (front, back) = raw.as_slices();
    let split = front.len();
    (
        &front[range.start.min(split)..range.end.min(split)],
        &back[range.start.saturating_sub(split)..range.end.saturating_sub(split)],
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SCROLLBACK;

    fn size(cols: u16, rows: u16) -> Size {
        Size { cols, rows }
    }
    /// A view that applies what it is given, like the app does.
    struct View {
        screen: Screen,
        place: Place,
        snapshots: usize,
    }
    impl View {
        fn new() -> Self {
            let screen = Screen::new(Size::default(), SCROLLBACK, None);
            Self { screen, place: Place { at: 0, sizes: 0 }, snapshots: 0 }
        }
        /// False once it has everything.
        fn advance(&mut self, history: &mut History) -> bool {
            match history.next(self.place, 32 * 1024) {
                Next::Current => return false,
                Next::Size(size) => {
                    self.screen.resize(size);
                    self.place.sizes += 1;
                }
                Next::Output { data, size } => {
                    assert_eq!(size, self.screen.size());
                    self.screen.feed(&data);
                    self.place.at += data.len() as u64;
                }
                Next::Gone => {
                    let Snapshot { place, data, size } = history.snapshot();
                    self.snapshots += 1;
                    self.screen.resize(size);
                    self.screen.feed(&data);
                    self.place = place;
                }
            }
            true
        }
    }
    fn text(screen: &Screen) -> String {
        screen.tail(0, usize::MAX >> 1, usize::MAX)
    }

    #[test]
    fn views_of_any_speed_end_up_with_the_same_screen() {
        let mut history = History::new(size(80, 24), SCROLLBACK, None);
        let mut whole = Screen::new(size(80, 24), SCROLLBACK, None);
        let mut views = [View::new(), View::new(), View::new()];
        for step in 0..4000u32 {
            let text = format!(
                "\x1b[3{}m{step} {}\x1b[0m\r\n",
                step % 8,
                "日é-".repeat(step as usize % 60)
            );
            // Pieces end anywhere, also inside a character or a sequence.
            for piece in text.as_bytes().chunks(37) {
                history.push(piece);
                whole.feed(piece);
            }
            if step % 700 == 699 {
                let new = size(60 + (step % 50) as u16, 20 + (step % 9) as u16);
                // On the way there it passes through other sizes.
                for new in [size(20 + step as u16 % 90, 5), new] {
                    history.resize(new);
                    whole.resize(new);
                }
            }
            // One keeps up, one falls behind now and then, one comes back at the end.
            views[0].advance(&mut history);
            if step % 900 == 0 {
                views[1].advance(&mut history);
            }
        }
        for view in &mut views {
            while view.advance(&mut history) {}
            assert_eq!(text(&view.screen), text(&whole));
            assert_eq!((view.place.at, view.screen.size()), (history.end(), whole.size()));
        }
        assert_eq!(views[0].snapshots, 0);
        assert!(views[1].snapshots > 1 && views[2].snapshots == 1);
        assert!(history.raw.capacity() <= 2 * RAW);
    }

    #[test]
    fn nothing_is_interpreted_until_someone_asks() {
        let mut history = History::new(Size::default(), SCROLLBACK, None);
        history.push(&vec![b'x'; RAW]);
        assert!(history.screen.is_none());
        assert!(matches!(history.next(history.place(5), 10), Next::Output { .. }));
        assert!(history.screen.is_none());
        history.push(b"y");
        assert!(history.screen.is_some(), "the first bytes are about to go");
    }

    #[test]
    fn a_view_that_knows_the_future_starts_over() {
        // It was attached to a process that is gone.
        let mut history = History::new(Size::default(), SCROLLBACK, None);
        history.push(b"hello");
        assert!(matches!(history.next(history.place(6), 10), Next::Gone));
        assert_eq!(history.snapshot().place, Place { at: 5, sizes: 1 });
        assert!(matches!(history.next(history.place(5), 10), Next::Current));
        // One that comes back hears about the size that was set meanwhile.
        history.resize(size(90, 30));
        let place = history.place(5);
        assert!(matches!(history.next(place, 10), Next::Size(Size { cols: 90, .. })));
        let place = Place { sizes: place.sizes + 1, ..place };
        assert!(matches!(history.next(place, 10), Next::Current));
    }

    #[test]
    fn a_snapshot_inside_a_sequence_continues_with_the_whole_sequence() {
        let mut history = History::new(Size::default(), SCROLLBACK, None);
        history.push(b"one\x1b[31");
        assert_eq!(history.snapshot().place.at, 3);
        // One that never ends does not hold everything up.
        history.push(b"m\x1b]52;c;");
        history.push(&vec![b'A'; RAW]);
        let Snapshot { place, data, .. } = history.snapshot();
        assert!(place.at == history.end() && data.ends_with(b"\x1b]9999;"));
        history.push(b"AA\x07two");
        let mut view = View::new();
        view.screen.feed(&data);
        view.place = place;
        while view.advance(&mut history) {}
        assert_eq!(text(&view.screen), "onetwo");
    }

    #[test]
    fn endless_resizing_is_bounded() {
        let mut history = History::new(Size::default(), SCROLLBACK, None);
        for step in 0..2000 {
            history.push(b"a\r\n");
            history.resize(size(20 + step % 100, 24));
        }
        assert!(history.sizes.len() <= SIZES);
        assert!(matches!(history.next(Place { at: 0, sizes: 0 }, 10), Next::Gone));
        assert_eq!(history.screen().size(), size(20 + 1999 % 100, 24));
        assert_eq!(text(history.screen()).lines().count(), 2000);
    }
}
