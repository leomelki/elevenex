//! Shared writer for both ends of a bridge.
use crate::{
    frame::{Frame, LONGEST},
    outbox::Outbox,
};
use bytes::BytesMut;
use parking_lot::Mutex;
use std::{io, sync::Arc};
use tokio::{
    io::{AsyncWrite, AsyncWriteExt},
    sync::Notify,
    time::Instant,
};

/// Our end of the connection, for everybody who has something to send.
#[derive(Clone, Default)]
pub struct Link(Arc<Shared>);

#[derive(Default)]
struct Shared {
    out: Mutex<Outbox>,
    wake: Notify,
}

impl Link {
    pub fn with<R>(&self, act: impl FnOnce(&mut Outbox) -> R) -> R {
        let done = act(&mut self.0.out.lock());
        self.0.wake.notify_one();
        done
    }
    pub fn say(&self, frame: Frame) {
        self.with(|out| out.say(frame));
    }
    /// Send what there is until the other side stops listening.
    pub async fn write(&self, mut output: impl AsyncWrite + Unpin) -> io::Result<()> {
        let mut packet = BytesMut::new();
        loop {
            let due = {
                let (mut out, now) = (self.0.out.lock(), Instant::now());
                while packet.len() < LONGEST
                    && let Some(frame) = out.next(now)
                {
                    frame.write(&mut packet);
                }
                let due = out.due();
                if !packet.is_empty() || due.is_some_and(|due| due <= now) {
                    out.settle(now).for_each(|frame| frame.write(&mut packet));
                }
                out.is_writing = !packet.is_empty();
                due
            };
            if packet.is_empty() {
                let late = async {
                    match due {
                        Some(due) => tokio::time::sleep_until(due).await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    () = self.0.wake.notified() => {}
                    () = late => {}
                }
                continue;
            }
            output.write_all_buf(&mut packet).await?;
            output.flush().await?;
        }
    }
}
