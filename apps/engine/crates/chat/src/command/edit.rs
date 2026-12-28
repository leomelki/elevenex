//! Changing a message that was sent, which replaces everything after it.

use super::{Theme, check_length};
use crate::{
    chat::Chat,
    feed::projector,
    project::{Prompt, file_link, fingerprint, is_upload},
    read::images,
    transcript::Transcript,
};
use base::{Error, Result, SessionId, TaskId, digest_hex};
use harness::{Body, Harness, Item, PromptImage, Saved};
use serde::Serialize;
use session::{Draft, Envelope, Mode};
use std::{path::PathBuf, sync::Arc};

const ELEMENTS: (&str, &str) =
    ("<elevenex_browser_elements_v1>", "</elevenex_browser_elements_v1>");

/// `SessionChatPromptEdit`: a message as it can be changed.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptEdit {
    task_id: TaskId,
    session_id: SessionId,
    item_id: String,
    /// Of the whole conversation, because the edit replaces its end.
    revision: String,
    text: String,
    /// Messages that would be dropped with it.
    later_prompts: usize,
    /// Files, pictures or mentions stay with the message.
    keeps_context: bool,
}

struct Original {
    item: Arc<Item>,
    harness: Arc<dyn Harness>,
    saved: Option<Saved>,
    envelope: Envelope,
    /// What the person wrote, and what the composer had added below it.
    text: String,
    added: Vec<String>,
    revision: String,
    later: usize,
}

impl Chat {
    pub async fn prompt_edit(
        &self,
        task: TaskId,
        session: SessionId,
        item_id: String,
    ) -> Result<PromptEdit> {
        let original = self.original(task, session, &item_id).await?;
        let envelope = &original.envelope;
        Ok(PromptEdit {
            task_id: task,
            session_id: session,
            item_id,
            keeps_context: !original.added.is_empty()
                || !images(&original.item).is_empty()
                || !envelope.mentions.is_empty()
                || !envelope.attachments.is_empty(),
            revision: original.revision,
            text: original.text,
            later_prompts: original.later,
        })
    }

    pub(super) async fn edit(
        &self,
        task: TaskId,
        session: SessionId,
        item_id: String,
        revision: String,
        text: String,
        theme: Option<Theme>,
    ) -> Result<()> {
        let original = self.original(task, session, &item_id).await?;
        if original.revision != revision {
            return Err(Error::conflict(
                "The conversation changed. Look at the message again before sending it.",
            )
            .code("content-changed"));
        }
        let text = text.trim();
        if text.is_empty() {
            return Err(Error::invalid("Write a message first."));
        }
        if text == original.text {
            return Err(Error::invalid("Change the message before sending it again."));
        }
        let mut kept = Vec::new();
        for image in images(&original.item) {
            let saved = original.saved.clone();
            let (harness, item) = (&*original.harness, &original.item.id);
            let (mime, data) = self.image_data(session, harness, saved, item, image).await?;
            kept.push(PromptImage { mime, data });
        }
        let parts = std::iter::once(text).chain(original.added.iter().map(String::as_str));
        let text = parts.collect::<Vec<_>>().join("\n\n");
        check_length(&text)?;
        let envelope = Envelope { text, note: theme.map(Theme::note), ..original.envelope };
        let draft = Draft { id: base::uuid().into(), envelope, images: kept, mode: Mode::Auto };
        self.0.options.sessions.edit(session, original.item.id.clone(), draft).await?;
        Ok(())
    }

    async fn original(&self, task: TaskId, session: SessionId, item_id: &str) -> Result<Original> {
        let now = self.0.options.sessions.snapshot(session).await?;
        if now.archived {
            return Err(crate::feed::archived());
        }
        if now.busy() || !now.queue.is_empty() || !now.sent.is_empty() {
            return Err(Error::conflict(
                "Wait until the agent has finished and nothing is queued before editing.",
            )
            .code("session-busy"));
        }
        let feed = self.feed(task, session, true).await?;
        let shown = feed.shown.lock();
        let (view, setting) = (shown.model.view(), shown.setting()?);
        let gone = || Error::conflict("This message can no longer be edited.").code("not-editable");
        let at = view.position(item_id).ok_or_else(gone)?;
        let item = view.get(at).ok_or_else(gone)?.clone();
        let Body::User(message) = &item.body else { return Err(gone()) };
        let prompt = Prompt::of(message);
        if !prompt.editable(message, projector(&self.0, setting).can_edit) {
            return Err(gone());
        }
        let envelope = prompt.envelope;
        let (text, added) = take_apart(&envelope.text, &self.0.options.uploads);
        check_length(&text)?;
        Ok(Original {
            revision: revision(shown.saved.as_ref(), view, &item),
            later: view
                .range(at + 1..view.len())
                .filter(|item| matches!(item.body, Body::User(_)))
                .count(),
            saved: shown.saved.clone(),
            item,
            harness: setting.harness.clone(),
            envelope,
            text,
            added,
        })
    }
}

/// Changes with the conversation, its length and its last item.
fn revision(saved: Option<&Saved>, view: &Transcript, item: &Item) -> String {
    let last = view.len().checked_sub(1).and_then(|last| view.get(last));
    let numbers = [fingerprint(item), view.len() as u64, last.map_or(0, |last| fingerprint(last))];
    let native = saved.map(|saved| saved.native_id.as_str()).unwrap_or_default();
    let numbers: Vec<u8> = numbers.iter().flat_map(|number| number.to_le_bytes()).collect();
    digest_hex([native.as_bytes(), item.id.as_bytes(), &numbers])
}

/// The composer adds browser elements and links to uploads below the text. They
/// stay with the message and are not for editing.
fn take_apart(text: &str, uploads: &[PathBuf]) -> (String, Vec<String>) {
    let mut added = Vec::new();
    let mut text = text.to_owned();
    if let (Some(start), Some(end)) = (text.find(ELEMENTS.0), text.rfind(ELEMENTS.1))
        && start < end
    {
        let end = end + ELEMENTS.1.len();
        added.push(text[start..end].to_owned());
        text.replace_range(start..end, "");
    }
    let is_link = |line: &&str| file_link(line).is_some_and(|(_, path)| is_upload(uploads, path));
    added.extend(text.lines().filter(is_link).map(|line| line.trim_end().to_owned()));
    let kept: Vec<&str> = text.lines().filter(|line| !is_link(line)).collect();
    (kept.join("\n").trim().to_owned(), added)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_composer_added_comes_back_unchanged() {
        let uploads = std::env::temp_dir().join("uploads");
        let path = uploads.join("7").join("0b0e3f4e-0000-4000-8000-000000000001").join("a.png");
        let link = format!("[a.png](<{}>)", path.display());
        let elements = format!("{}[{{\"id\":1}}]{}", ELEMENTS.0, ELEMENTS.1);
        let sent = format!("Look at ❶\nand [this](<other>)\n\n{elements}\n\n{link}");
        let uploads = [uploads];
        let (text, added) = take_apart(&sent, &uploads);
        assert_eq!(text, "Look at ❶\nand [this](<other>)");
        assert_eq!([text.clone()].into_iter().chain(added).collect::<Vec<_>>().join("\n\n"), sent);
        assert_eq!(take_apart("plain", &uploads), ("plain".into(), vec![]));
    }
}
