//! The native reader can be suspended indefinitely. Never block the watch on it.
use crate::protocol::{Command, Event, Phase};
use parking_lot::{Condvar, Mutex};
use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub struct Events {
    queue: Mutex<VecDeque<Event>>,
    exports: Mutex<Option<Arc<phone_host::NativeExports>>>,
    ready: Condvar,
    delivered_store: AtomicU64,
    pub stop: CancellationToken,
}

impl Events {
    pub fn attach(&self, channel: Arc<phone_host::NativeExports>) {
        *self.exports.lock() = Some(channel);
    }

    pub fn wake(&self) {
        // Synchronize with the wait below. Never notify while holding the export slot.
        let _queue = self.queue.lock();
        self.ready.notify_one();
    }

    pub fn export(&self, command: phone_host::ExportCommand) -> bool {
        let channel = self.exports.lock().clone();
        channel.is_some_and(|channel| channel.send(command))
    }

    pub fn enqueue(
        &self,
        sender: &tokio::sync::mpsc::Sender<Command>,
        command: Command,
    ) -> Option<()> {
        // Serialize retirement with attachment. Never leave a window for a
        // read to pass after accepting a disconnect or machine replacement.
        if matches!(command, Command::Open { .. } | Command::SignOut {} | Command::Disconnect {}) {
            let mut active = self.exports.lock();
            sender.try_send(command).ok()?;
            if let Some(channel) = active.take() {
                channel.revoke();
            }
            return Some(());
        }
        sender.try_send(command).ok()
    }

    pub fn close(&self) {
        let mut queue = self.queue.lock();
        self.stop.cancel();
        self.exports.lock().take();
        queue.clear();
        self.ready.notify_all();
    }

    pub fn forget_account(&self) {
        self.exports.lock().take();
        self.queue.lock().retain(|e| matches!(e, Event::Closed { .. }));
    }

    pub fn emit(&self, event: Event) {
        let mut queue = self.queue.lock();
        if self.stop.is_cancelled() {
            return;
        }
        match &event {
            Event::Closed { id, .. } => {
                self.exports.lock().take();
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
            if let Some(event) = self.exports.lock().as_ref().and_then(|e| e.take_event()) {
                return Some(Event::Export { event });
            }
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
