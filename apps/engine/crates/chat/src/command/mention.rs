//! Telling an agent about another conversation.

use crate::{
    chat::Chat,
    project::Prompt,
    text::{cut, line},
    transcript::Transcript,
};
use base::{Error, Result, SessionId, clip_utf16};
use harness::Body;
use session::Mention;

const MENTIONS: usize = 8;
/// What the agent gets of one conversation, in UTF-16 units.
const SNAPSHOT: usize = 4_000;

impl Chat {
    pub(super) async fn mentions(
        &self,
        from: SessionId,
        mentioned: Vec<SessionId>,
    ) -> Result<Vec<Mention>> {
        let twice = mentioned.iter().enumerate().any(|(at, id)| mentioned[..at].contains(id));
        if mentioned.len() > MENTIONS || twice {
            return Err(Error::invalid("Mention up to 8 different conversations."));
        }
        let mut mentions = Vec::with_capacity(mentioned.len());
        for session in mentioned {
            if session == from {
                return Err(Error::invalid("A conversation cannot mention itself."));
            }
            let row = self.context().sessions.row(session).await?;
            let view = self.transcript(session).await?;
            let title = row.name.as_deref().and_then(|name| line(name, 300));
            let title = title.unwrap_or_else(|| format!("Session {session}"));
            let head = format!(
                "Session {session} of task {}, with {}. The end of the conversation:",
                row.task, row.harness
            );
            let snapshot = format!("{head}\n\n{}", snapshot(&view, SNAPSHOT));
            mentions.push(Mention { session, title, snapshot });
        }
        Ok(mentions)
    }
}

/// What was asked and answered last, oldest first, without the work in between.
fn snapshot(view: &Transcript, units: usize) -> String {
    let (mut parts, mut left) = (Vec::new(), units);
    for item in view.range(0..view.len()).rev() {
        let (who, text) = match &item.body {
            Body::User(message) => ("User", Prompt::of(message).envelope.text),
            Body::Assistant { text, phase, .. } if *phase != Some(harness::Phase::Commentary) => {
                ("Agent", text.clone())
            }
            _ => continue,
        };
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        // The latest answer may take most of the room, the rest shares it.
        let share = left.min(if parts.is_empty() { units * 5 / 8 } else { units / 4 });
        let kept = clip_utf16(text, share.saturating_sub(16));
        if kept.text.is_empty() {
            break;
        }
        let more = if kept.cut { " […]" } else { "" };
        let part = format!("{who}: {}{more}", kept.text);
        left = left.saturating_sub(base::utf16_len(&part) + 2);
        parts.push(part);
    }
    if parts.is_empty() {
        return "Nothing was said yet.".into();
    }
    parts.reverse();
    cut(&parts.join("\n\n"), units)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base::Millis;
    use harness::{Item, Timeline, UserMessage};
    use std::sync::Arc;

    #[test]
    fn a_snapshot_ends_with_the_latest_words_and_fits() {
        let item =
            |n: usize, body| Arc::new(Item { id: format!("{n}").into(), at: Millis(0), body });
        let mut items = Vec::new();
        for n in 0..40 {
            let text = format!("question {n} {}", "x".repeat(500));
            items.push(item(n * 2, Body::User(UserMessage { text, ..Default::default() })));
            let text = format!("answer {n} {}", "y".repeat(9_000));
            items.push(item(n * 2 + 1, Body::Assistant { text, phase: None, plan: false }));
        }
        let timeline = Timeline { items, epoch: 0, revision: 0, bookmark: Box::new(()) };
        let text = snapshot(&Transcript::new(Arc::new(timeline)), SNAPSHOT);
        assert!(text.len() <= SNAPSHOT && text.len() > SNAPSHOT / 2);
        assert!(text.contains("question 39") && text.contains("Agent: answer 39"));
        let empty = Transcript::new(Timeline::empty());
        assert_eq!(snapshot(&empty, 100), "Nothing was said yet.");
    }
}
