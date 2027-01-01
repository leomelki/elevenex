//! The native reader can be suspended indefinitely. Never block the watch on it.
use crate::protocol::{Event, Phase};
use parking_lot::{Condvar, Mutex};
use std::{
    collections::VecDeque,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub struct Events {
    queue: Mutex<VecDeque<Event>>,
    ready: Condvar,
    delivered_store: AtomicU64,
    pub stop: CancellationToken,
}

impl Events {
    pub fn close(&self) {
        let mut queue = self.queue.lock();
        self.stop.cancel();
        queue.clear();
        self.ready.notify_all();
    }

    pub fn forget_account(&self) {
        self.queue.lock().retain(|e| matches!(e, Event::Closed { .. }));
    }

    pub fn emit(&self, event: Event) {
        let mut queue = self.queue.lock();
        if self.stop.is_cancelled() {
            return;
        }
        match &event {
            Event::Closed { id, .. } => {
                queue.retain(|e| !matches!(e, Event::Workspace {id: old,..} if old == id))
            }
            Event::State { phase, .. } => {
                queue.retain(|e| match e {
                    Event::State { .. } => false,
                    Event::Browser { .. } => *phase == Phase::SigningIn,
                    _ => true,
                });
            }
            _ => {}
        }
        // Unconsumed opens can fill only half the queue before send refuses
        // new work. Leave room for in-flight closures and vault operations.
        if queue.len() >= 96 {
            drop(queue);
            self.close();
            return;
        }
        queue.push_back(event);
        self.ready.notify_one();
    }

    pub fn busy(&self) -> bool {
        self.queue.lock().len() >= 48
    }

    pub fn delivered(&self, id: u64) -> bool {
        id <= self.delivered_store.load(Ordering::Acquire)
    }

    pub fn next(&self, timeout: Duration) -> Option<Event> {
        let deadline = Instant::now() + timeout;
        let mut queue = self.queue.lock();
        while queue.is_empty() && !self.stop.is_cancelled() {
            if self.ready.wait_until(&mut queue, deadline).timed_out() {
                break;
            }
        }
        let next = queue.pop_front();
        if let Some(Event::Store { id, .. }) = &next {
            self.delivered_store.store(*id, Ordering::Release);
        }
        next
    }
}
