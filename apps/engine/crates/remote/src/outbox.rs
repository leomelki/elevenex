//! What waits to be sent to the desktop, and what goes first.
//!
//! Many channels share one connection. A terminal, a click or a small answer
//! must not wait for a download, so channels that have sent little lately go
//! before the others, and the others take turns.

use crate::{
    frame::{Frame, Kind},
    pace::Pace,
};
use bytes::Bytes;
use rustc_hash::FxHashMap;
use std::{collections::VecDeque, sync::Arc, task::Waker, time::Duration};
use tokio::{sync::Notify, time::Instant};

/// How much of a channel the other side takes before it has used any of it.
pub const WINDOW: usize = 512 * 1024;
/// The largest piece: what a more important one may have to wait for.
pub const CHUNK: usize = 16 * 1024;
/// Read ahead for one channel, so that the connection never waits for it.
const AHEAD: usize = 4 * CHUNK;
/// A channel that sent less than this in the last moment is a quick one.
const QUICK: f64 = 64.0 * 1024.0;
const MOMENT: Duration = Duration::from_millis(500);
/// What the other side has to be told about its own data waits for something to go
/// along with, up to this time and this many bytes. SSH does not send a second
/// small packet before the first was confirmed, which can take 40 ms, and the
/// second one would be a key or its echo.
const LINGER: Duration = Duration::from_millis(500);
const MUCH: usize = 32 * 1024;
/// Quick channels may exceed what the pace allows by this much.
const EXTRA: usize = 32 * 1024;

struct Queue {
    parts: VecDeque<Bytes>,
    waiting: usize,
    /// What may still be read for this channel.
    credit: usize,
    /// Nothing more comes, and whether that was said.
    ended: Option<bool>,
    /// Sent lately; half of it is forgotten every moment.
    lately: (f64, Instant),
    /// Wakes whoever reads for this channel.
    room: Arc<Notify>,
    writer: Option<Waker>,
}

impl Queue {
    fn wake(&mut self) {
        self.room.notify_one();
        if let Some(writer) = self.writer.take() {
            writer.wake();
        }
    }
    fn is_quick(&mut self, now: Instant) -> bool {
        let (bytes, since) = self.lately;
        let halves = (now - since).as_secs_f64() / MOMENT.as_secs_f64();
        self.lately = (bytes * 0.5f64.powf(halves), now);
        self.lately.0 < QUICK
    }
}

#[derive(Default)]
pub struct Outbox {
    control: VecDeque<Frame>,
    queues: FxHashMap<u32, Queue>,
    /// Channels with something to send, in the order of their turns.
    turns: VecDeque<u32>,
    pace: Pace,
    owed: Owed,
    /// What was taken out is not written yet.
    pub is_writing: bool,
}

/// What the other side does not know yet.
#[derive(Default)]
struct Owed {
    /// Bytes that arrived, and when the first and the last of them did.
    arrived: usize,
    since: Option<Instant>,
    last: Option<Instant>,
    /// Bytes of each channel that were used.
    used: FxHashMap<u32, usize>,
    most: usize,
}

impl Outbox {
    pub fn control_len(&self) -> usize {
        self.control.len()
    }

    pub fn wait(&mut self, channel: u32, writer: &Waker) {
        if let Some(queue) = self.queues.get_mut(&channel) {
            queue.writer = Some(writer.clone());
        }
    }

    pub fn flushed(&self, channel: u32) -> bool {
        self.queues.get(&channel).is_none_or(|queue| queue.waiting == 0)
    }

    pub fn say(&mut self, frame: Frame) {
        self.control.push_back(frame);
    }

    pub fn open(&mut self, channel: u32, now: Instant) -> Arc<Notify> {
        let room = Arc::new(Notify::new());
        let queue = Queue {
            parts: VecDeque::new(),
            waiting: 0,
            credit: WINDOW,
            ended: None,
            lately: (0.0, now),
            room: room.clone(),
            writer: None,
        };
        self.queues.insert(channel, queue);
        room
    }
    /// Forget the channel and what it had to send.
    pub fn forget(&mut self, channel: u32) {
        if let Some(mut queue) = self.queues.remove(&channel) {
            queue.wake();
            self.owed.used.remove(&channel);
            self.turns.retain(|id| *id != channel);
        }
    }

    /// How much may be read for this channel now. `None` if it is over.
    pub fn room(&self, channel: u32) -> Option<usize> {
        let queue = self.queues.get(&channel)?;
        Some(queue.credit.min(AHEAD.saturating_sub(queue.waiting)))
    }
    pub fn data(&mut self, channel: u32, bytes: Bytes) {
        let Some(queue) = self.queues.get_mut(&channel).filter(|_| !bytes.is_empty()) else {
            return;
        };
        if queue.parts.is_empty() {
            self.turns.push_back(channel);
        }
        queue.credit = queue.credit.saturating_sub(bytes.len());
        queue.waiting += bytes.len();
        queue.parts.push_back(bytes);
    }
    /// Nothing more comes on this channel, but what waits is still sent.
    pub fn end(&mut self, channel: u32) {
        let Some(queue) = self.queues.get_mut(&channel).filter(|queue| queue.ended.is_none())
        else {
            return;
        };
        queue.ended = Some(false);
        if queue.parts.is_empty() {
            self.turns.push_back(channel);
        }
    }

    pub fn arrived(&mut self, bytes: usize, now: Instant) {
        self.owed.arrived += bytes;
        self.owed.most = self.owed.most.max(self.owed.arrived);
        self.owed.since.get_or_insert(now);
        self.owed.last = Some(now);
    }
    pub fn used(&mut self, channel: u32, bytes: usize, now: Instant) {
        let used = self.owed.used.entry(channel).or_default();
        *used += bytes;
        self.owed.most = self.owed.most.max(*used);
        self.owed.since.get_or_insert(now);
    }
    /// When the other side has to be told, if nothing else is sent before.
    pub fn due(&self) -> Option<Instant> {
        self.owed.since.map(|since| if self.owed.most >= MUCH { since } else { since + LINGER })
    }
    pub fn settle(&mut self, now: Instant) -> impl Iterator<Item = Frame> {
        let Owed { arrived, last, used, .. } = std::mem::take(&mut self.owed);
        let late = last.map_or(Duration::ZERO, |last| now - last);
        let arrived = (arrived > 0).then(|| Frame::arrived(arrived, late));
        let used = used.into_iter().map(|(id, bytes)| Frame::number(Kind::Credit, id, bytes));
        arrived.into_iter().chain(used)
    }

    /// Everything is written, and no channel can get anything more.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub fn is_quiet(&self) -> bool {
        !self.is_writing
            && self.control.is_empty()
            && self.queues.values().all(|queue| queue.ended == Some(true))
    }

    /// Everything was sent, and that it was everything.
    pub fn is_done(&self, channel: u32) -> bool {
        self.queues.get(&channel).is_none_or(|queue| queue.ended == Some(true))
    }

    /// The other side has used this much. False if it had not been sent.
    #[must_use]
    pub fn credit(&mut self, channel: u32, bytes: usize) -> bool {
        // Late news of a channel that is over.
        let Some(queue) = self.queues.get_mut(&channel) else { return true };
        if bytes > WINDOW - queue.credit {
            return false;
        }
        queue.credit += bytes;
        queue.wake();
        queue.credit + queue.waiting <= WINDOW
    }
    #[must_use]
    pub fn confirmed(&mut self, bytes: usize, late: Duration, now: Instant) -> bool {
        self.pace.confirmed(bytes, late, now)
    }

    /// What to send now.
    pub fn next(&mut self, now: Instant) -> Option<Frame> {
        if let Some(frame) = self.control.pop_front() {
            return Some(frame);
        }
        if self.turns.is_empty() {
            return None;
        }
        if self.pace.runs_out(now) {
            // The answer brings everything that is owed.
            return Some(Frame::new(Kind::Ping, 0, Bytes::new()));
        }
        let room = self.pace.room(now);
        let hurried = (room > 0 || self.pace.flying() < self.pace.window(now) + EXTRA).then(|| {
            let queues = &mut self.queues;
            self.turns
                .iter()
                .position(|id| queues.get_mut(id).is_some_and(|queue| queue.is_quick(now)))
        });
        let at = hurried.flatten().or((room > 0).then_some(0))?;
        let channel = self.turns.remove(at)?;
        let queue = self.queues.get_mut(&channel)?;
        let Some(mut part) = queue.parts.pop_front() else {
            queue.ended = Some(true);
            queue.wake();
            return Some(Frame::new(Kind::End, channel, Bytes::new()));
        };
        let piece = part.split_to(part.len().min(CHUNK));
        if !part.is_empty() {
            queue.parts.push_front(part);
        }
        queue.waiting -= piece.len();
        queue.lately.0 += piece.len() as f64;
        queue.wake();
        if !queue.parts.is_empty() || queue.ended.is_some() {
            self.turns.push_back(channel);
        }
        self.pace.sent(piece.len(), now);
        Some(Frame::new(Kind::Data, channel, piece))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bulk(bytes: usize) -> Bytes {
        Bytes::from(vec![0; bytes])
    }

    #[tokio::test(start_paused = true)]
    async fn a_key_does_not_wait_for_a_download() {
        let mut out = Outbox::default();
        out.open(1, Instant::now());
        out.open(2, Instant::now());
        // Until nothing more may leave.
        let mut sent = 0;
        loop {
            while out.room(1).unwrap() > 0 {
                let room = out.room(1).unwrap();
                out.data(1, bulk(room));
            }
            let Some(frame) = out.next(Instant::now()) else { break };
            sent += frame.body.len();
        }
        assert!((64 * 1024..160 * 1024).contains(&sent), "{sent}");
        out.data(2, Bytes::from_static(b"a"));
        let frame = out.next(Instant::now()).expect("the key waits");
        assert_eq!((frame.channel, &*frame.body), (2, &b"a"[..]));
        assert!(out.next(Instant::now()).is_none());

        // Those with much to say take turns.
        out.open(3, Instant::now());
        assert!(out.confirmed(sent + 1, Duration::ZERO, Instant::now()));
        let mut turns = Vec::new();
        for _ in 0..60 {
            for id in [1, 3] {
                assert!(out.credit(id, WINDOW - out.queues[&id].credit - out.queues[&id].waiting));
                let room = out.room(id).unwrap();
                out.data(id, bulk(room));
            }
            let frame = out.next(Instant::now()).unwrap();
            assert!(out.confirmed(frame.body.len(), Duration::ZERO, Instant::now()));
            turns.push(frame.channel);
        }
        assert!(turns[50..].windows(2).all(|pair| pair[0] != pair[1]), "{turns:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn news_of_small_things_wait_for_company() {
        let mut out = Outbox::default();
        let start = Instant::now();
        assert!(out.due().is_none());
        out.arrived(10, start);
        out.used(1, 10, start);
        assert_eq!(out.due(), Some(start + LINGER));
        tokio::time::advance(LINGER / 2).await;
        out.arrived(5, Instant::now());
        tokio::time::advance(LINGER / 2).await;
        let told: Vec<_> = out.settle(Instant::now()).collect();
        assert_eq!(told, [Frame::arrived(15, LINGER / 2), Frame::number(Kind::Credit, 1, 10)]);
        assert!(out.due().is_none());
        out.used(1, MUCH, start);
        assert_eq!(out.due(), Some(start));
    }

    #[tokio::test(start_paused = true)]
    async fn the_end_comes_after_the_data() {
        let mut out = Outbox::default();
        out.open(1, Instant::now());
        out.data(1, bulk(CHUNK + 1));
        out.end(1);
        out.end(1);
        let kinds: Vec<_> =
            std::iter::from_fn(|| out.next(Instant::now()).map(|frame| frame.kind)).collect();
        assert_eq!(kinds, [Kind::Data, Kind::Data, Kind::End]);
        assert!(!out.credit(1, WINDOW), "more than was sent");
        out.forget(1);
        assert!(out.credit(1, 1) && out.room(1).is_none());
    }
}
