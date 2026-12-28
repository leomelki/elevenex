//! What an agent may do without the person, and what it may not.

use super::Me;
use base::{Error, Result};
use harness::{Ask, AskKind, Body, Info};
use session::{Envelope, Row, Snapshot};

/// How far the person lets a conversation go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Authority {
    pub planning: bool,
    /// It may run anything without asking.
    pub unrestricted: bool,
    /// Its harness asks the person itself before it calls one of our tools, so
    /// a call that arrives has been allowed.
    pub asked: bool,
}

/// Whether a conversation may start programs on the machine now, or the person
/// has to be asked. For features that bring their own tools.
pub fn may_run(now: &Snapshot, harness: &Info) -> bool {
    let authority = Authority::of(now, harness);
    authority.unrestricted || authority.asked
}

/// The mode without limits. Every harness that has modes calls it this.
const UNRESTRICTED: &str = "bypassPermissions";

impl Authority {
    pub fn of(now: &Snapshot, harness: &Info) -> Self {
        let mode = now.reported.permission_mode.as_ref().or(now.settings.permission_mode.as_ref());
        Self {
            planning: now.reported.plan.unwrap_or(now.settings.plan),
            unrestricted: mode.is_some_and(|mode| mode == UNRESTRICTED) || never_asks(harness),
            // Codex and OpenCode are told to let our tools pass, because they
            // could not ask well. Antigravity may or may not ask.
            asked: harness.id == "claude",
        }
    }

    /// Questions are for whoever knows the answer. Everything else a
    /// conversation asks is about what it is allowed to do.
    pub fn may_answer(ask: &Ask) -> bool {
        matches!(ask.kind, AskKind::Questions { .. })
    }
}

/// An agent without modes, such as Pi, does whatever it is told.
pub(super) fn never_asks(harness: &Info) -> bool {
    harness.permission_modes.is_empty()
}

impl Me {
    pub(super) fn delegated(&self, other: &Row) -> bool {
        other.delegated_by.as_ref().is_some_and(|by| by.id == self.id)
    }

    /// Refuse to do `what` to another conversation or task unless the person
    /// wants it. An agent has to say so in as many words, and one that no
    /// person ever wrote to cannot know.
    pub(super) async fn needs_person(&self, claimed: bool, what: &str) -> Result<()> {
        if !claimed {
            return Err(Error::forbidden(format!(
                "{what} needs the user's word. If they asked for it, call again with userRequested: true. If not, ask them first."
            ))
            .code("needs-user"));
        }
        if !self.heard_from_person().await? {
            return Err(Error::forbidden(format!(
                "{what} needs the user's word, and no user has written in this conversation. Tell the conversation that delegated your work."
            ))
            .code("needs-user"));
        }
        Ok(())
    }

    async fn heard_from_person(&self) -> Result<bool> {
        let said = self.engine.chat.transcript(self.id).await?;
        Ok(said.range(0..said.len()).rev().any(|item| match &item.body {
            Body::User(message) => {
                let envelope = Envelope::decode(&message.text);
                envelope.from.is_none() && envelope.updates.is_empty()
            }
            _ => false,
        }))
    }
}
