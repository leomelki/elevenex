//! The bounded request side of a conversation owned by a single driver task.
//! The last handle dropping closes its receiver.

use crate::{Conversation, Decision, Later, Prompt, Selection, SendError};
use base::{Error, Result};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};

pub type Sent = Result<(), SendError>;

pub enum Request {
    Send(Prompt, oneshot::Sender<Sent>),
    Steer(Prompt, oneshot::Sender<Sent>),
    Interrupt(oneshot::Sender<Result<()>>),
    Select(Selection, oneshot::Sender<Result<()>>),
    Mode(String, oneshot::Sender<Result<()>>),
    Plan(bool, oneshot::Sender<Result<()>>),
    Decide(Arc<str>, Decision, oneshot::Sender<Result<()>>),
    Close(oneshot::Sender<()>),
}

pub struct Handle {
    requests: mpsc::Sender<Request>,
    ended: fn() -> Error,
    stop_work: &'static str,
    background: &'static str,
}

impl Handle {
    /// These drivers have no independent background controls. Explain why in
    /// the agent's own terms, including how to stop the work if possible.
    pub fn channel(
        ended: fn() -> Error,
        stop_work: &'static str,
        background: &'static str,
    ) -> (Self, mpsc::Receiver<Request>) {
        let (requests, receiver) = mpsc::channel(32);
        (Self { requests, ended, stop_work, background }, receiver)
    }

    async fn deliver(&self, make: impl FnOnce(oneshot::Sender<Sent>) -> Request) -> Sent {
        let (reply, answer) = oneshot::channel();
        if self.requests.send(make(reply)).await.is_err() {
            return Err(SendError::Refused((self.ended)()));
        }
        // Once queued, a lost reply can no longer prove the prompt did not run.
        answer.await.unwrap_or_else(|_| Err(SendError::Unknown((self.ended)())))
    }

    async fn ask(&self, make: impl FnOnce(oneshot::Sender<Result<()>>) -> Request) -> Result<()> {
        let (reply, answer) = oneshot::channel();
        self.requests.send(make(reply)).await.map_err(|_| (self.ended)())?;
        answer.await.map_err(|_| (self.ended)())?
    }
}

impl Conversation for Handle {
    fn send(&self, prompt: Prompt) -> Later<'_, Sent> {
        Box::pin(self.deliver(|reply| Request::Send(prompt, reply)))
    }
    fn steer(&self, prompt: Prompt) -> Later<'_, Sent> {
        Box::pin(self.deliver(|reply| Request::Steer(prompt, reply)))
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        Box::pin(self.ask(Request::Interrupt))
    }
    fn select(&self, selection: Selection) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Request::Select(selection, reply)))
    }
    fn set_permission_mode(&self, mode: String) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Request::Mode(mode, reply)))
    }
    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>> {
        Box::pin(self.ask(move |reply| Request::Plan(enabled, reply)))
    }
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Request::Decide(id, decision, reply)))
    }
    fn stop_work(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Err(Error::invalid(self.stop_work).code("unsupported")) })
    }
    fn background(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Err(Error::invalid(self.background).code("unsupported")) })
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(async {
            let (reply, done) = oneshot::channel();
            if self.requests.send(Request::Close(reply)).await.is_ok() {
                let _ = done.await;
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_a_prompt_that_never_entered_the_channel_is_refused() {
        let (handle, mut requests) = Handle::channel(|| Error::unavailable("ended"), "", "");
        let prompt = Prompt { id: "p".into(), text: "hello".into(), images: vec![] };
        let lost = async {
            drop(requests.recv().await);
        };
        let (sent, ()) = tokio::join!(handle.send(prompt.clone()), lost);
        assert!(matches!(sent, Err(SendError::Unknown(_))));
        drop(requests);
        assert!(matches!(handle.steer(prompt).await, Err(SendError::Refused(_))));
    }
}
