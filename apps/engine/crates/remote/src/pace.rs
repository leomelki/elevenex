//! How much may be on its way to the other side at once.
//!
//! What was written cannot be overtaken any more: it waits in pipes, in sshd, in
//! the relay and in the network, and a pressed key waits behind it. So no more
//! is sent than keeps the slowest part busy, twice what fits on the way there
//! and back. Both are measured, as BBR does it: the best rate at which data was
//! confirmed, and the shortest time a confirmation took. A new connection starts
//! small, and the amount doubles with every round trip until more brings nothing.

use std::{collections::VecDeque, time::Duration};
use tokio::time::Instant;

const LEAST: usize = 64 * 1024;
const MOST: usize = 8 << 20;
/// A queue hides how long the way really is, so it is let run empty this often.
const REMEASURE: Duration = Duration::from_secs(10);

#[derive(Default)]
pub struct Pace {
    sent: u64,
    confirmed: u64,
    /// Packets on their way: where each ends, when it left and what had been
    /// confirmed by then.
    flying: VecDeque<(u64, Instant, u64)>,
    /// How long the shortest way there and back is, and when that was seen.
    way: Option<(Duration, Instant)>,
    /// Bytes per second: the best of this period, and of the one before it.
    rates: [f64; 2],
    period: Option<Instant>,
    /// Nothing leaves until the way is empty.
    emptying: bool,
    /// What leaves next measures the way anew.
    outdated: bool,
    /// When the way was empty last.
    filling: Option<Instant>,
}

impl Pace {
    pub fn flying(&self) -> usize {
        (self.sent - self.confirmed) as usize
    }

    /// Whether it is time to let the way run empty. True once: the other side has
    /// to be asked for what it did not confirm yet.
    pub fn runs_out(&mut self, now: Instant) -> bool {
        let old = self.way.is_some_and(|(_, seen)| now - seen > REMEASURE);
        let begins = old && !self.emptying && self.flying() > 0;
        self.emptying |= old;
        begins
    }

    /// How much more may leave now.
    pub fn room(&self, now: Instant) -> usize {
        if self.emptying && self.flying() > 0 {
            return 0;
        }
        self.window(now).saturating_sub(self.flying())
    }

    pub fn window(&self, now: Instant) -> usize {
        let Some((way, _)) = self.way else { return LEAST };
        // On an empty way all of it would become a queue at once.
        let filled = self.filling.is_some_and(|since| now - since > way);
        let times = if filled { 2.0 } else { 1.0 };
        let rate = self.rates[0].max(self.rates[1]);
        ((times * rate * way.as_secs_f64()) as usize).clamp(LEAST, MOST)
    }

    pub fn sent(&mut self, bytes: usize, now: Instant) {
        if self.flying() == 0 {
            self.filling = Some(now);
            self.outdated |= std::mem::take(&mut self.emptying);
        }
        self.sent += bytes as u64;
        self.flying.push_back((self.sent, now, self.confirmed));
    }

    /// The other side has this many more bytes, and said so `late`. False if they
    /// were never sent.
    #[must_use]
    pub fn confirmed(&mut self, bytes: usize, late: Duration, now: Instant) -> bool {
        self.confirmed += bytes as u64;
        if self.confirmed > self.sent {
            return false;
        }
        let mut last = None;
        while let Some(&packet) = self.flying.front()
            && packet.0 <= self.confirmed
        {
            last = Some(packet);
            self.flying.pop_front();
        }
        let Some((_, left, before)) = last else { return true };
        let took = (now - left).saturating_sub(late).max(Duration::from_micros(50));
        match self.way {
            Some((way, _)) if way < took && !self.outdated => {}
            _ => (self.way, self.outdated) = (Some((took, now)), false),
        }
        let rate = (self.confirmed - before) as f64 / took.as_secs_f64();
        let period = self.way.map_or(took, |(way, _)| way * 10).max(Duration::from_secs(1));
        if self.period.is_none_or(|since| now - since > period) {
            self.period = Some(now);
            self.rates = [0.0, self.rates[0]];
        }
        self.rates[0] = self.rates[0].max(rate);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A line with a rate, a length, and room for everything it is given.
    /// Returns the share of the line that was used and the longest queue.
    fn drive(rate: f64, way: Duration, for_: Duration) -> (f64, Duration) {
        let mut pace = Pace::default();
        let start = Instant::now();
        let mut now = start;
        let mut free = start;
        let mut arriving: VecDeque<(Instant, usize)> = VecDeque::new();
        let (mut delivered, mut longest) = (0usize, Duration::ZERO);
        while now - start < for_ {
            while arriving.front().is_some_and(|(at, _)| *at <= now) {
                let (at, bytes) = arriving.pop_front().unwrap();
                assert!(pace.confirmed(bytes, Duration::ZERO, at));
                delivered += bytes;
            }
            pace.runs_out(now);
            while pace.room(now) > 0 {
                let packet = 16 * 1024;
                pace.sent(packet, now);
                free = free.max(now) + Duration::from_secs_f64(packet as f64 / rate);
                arriving.push_back((free + way, packet));
                if now - start > for_ / 2 {
                    longest = longest.max(free - now);
                }
            }
            now += Duration::from_micros(500);
        }
        (delivered as f64 / rate / for_.as_secs_f64(), longest)
    }

    #[test]
    fn uses_the_line_without_filling_it_up() {
        for (megabits, way) in [(5.0, 40), (50.0, 30), (200.0, 120), (1000.0, 2)] {
            let rate = megabits * 125_000.0;
            let way = Duration::from_millis(way);
            let (used, queue) = drive(rate, way, Duration::from_secs(30));
            assert!(used > 0.85, "{megabits} Mbit/s, {way:?}: only {used:.2} used");
            // The smallest amount takes a slow line a moment.
            let least = Duration::from_secs_f64(LEAST as f64 / rate);
            let most = way * 3 / 2 + least + Duration::from_millis(10);
            assert!(queue < most, "{megabits} Mbit/s, {way:?}: {queue:?} to wait");
        }
    }

    #[test]
    fn refuses_confirmations_of_nothing() {
        let mut pace = Pace::default();
        pace.sent(10, Instant::now());
        assert!(!pace.confirmed(11, Duration::ZERO, Instant::now()));
    }
}
