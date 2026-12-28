//! Single things a reader opens: the work of a turn, the evidence of a tool, a
//! long text, a picture, the files a turn changed.

use crate::{
    changes::edits,
    chat::Chat,
    feed::{Setting, exchange_of, projector},
    folded::{Activity, Turn},
    ports::{ChangesPage, ChangesRead, Exchange},
    project::{Source, evidence_revision, starts},
    text::{from_offset, revision},
    transcript::{Links, Transcript},
    window::Frame,
    wire::{Record, TextSource},
};
use base::{Context as _, Error, Kind, Result, SessionId, TaskId, clip_utf16, utf16_len};
use base64::{Engine, prelude::BASE64_STANDARD};
use harness::{Body, Harness, Image, Item, ItemId, Saved};
use serde::{Deserialize, Serialize};
use serde_json::value::{RawValue, to_raw_value};
use std::{ops::Range, sync::Arc};
use tokio::task::spawn_blocking;

/// What one content page holds, in UTF-16 units.
const PAGE: usize = 16_000;

/// `SessionChatTurnTimelinePage`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnActivity {
    task_id: TaskId,
    session_id: SessionId,
    turn_id: String,
    revision: String,
    offset: usize,
    #[serde(flatten)]
    activity: Activity,
}

/// A tool row's evidence by the id and revision it was announced with.
#[derive(Clone, Debug, Deserialize)]
pub struct ToolRef {
    pub id: String,
    pub revision: String,
}
/// `SessionChatToolSource`. In a folded turn both revisions are the turn's.
#[derive(Clone, Debug)]
pub struct ToolRead {
    pub turn: Option<String>,
    pub item: ToolRef,
    pub result: Option<ToolRef>,
}
/// `SessionChatToolDetailsReply`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDetails {
    task_id: TaskId,
    session_id: SessionId,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    item: Evidence,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Evidence>,
}
#[derive(Serialize)]
struct Evidence {
    id: String,
    revision: String,
    record: Box<RawValue>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Part {
    Text,
    /// What a tool was called with.
    Input,
}
#[derive(Clone, Debug)]
pub struct ContentRead {
    pub item: String,
    pub part: Part,
    pub offset: usize,
    /// Read this version of a message, which may have grown since.
    pub source: Option<TextSource>,
}
/// `SessionChatContent`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Content {
    pub item_id: String,
    pub part: Part,
    pub offset: usize,
    pub text: String,
    pub next_offset: Option<usize>,
    pub total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// `SessionChatMedia`. The source is a `data:` URL.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub item_id: String,
    pub media_id: String,
    pub source: String,
}

/// `SessionChatChangesPage`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnChangesPage {
    turn_id: String,
    #[serde(flatten)]
    page: ChangesPage,
}

impl Chat {
    /// The work of a folded turn, from an offset on. Everything at once if it is
    /// not enormous.
    pub async fn activity(
        &self,
        task: TaskId,
        session: SessionId,
        turn: String,
        revision: String,
        offset: usize,
    ) -> Result<TurnActivity> {
        let (frame, setting) = self.look(task, session).await?;
        let context = self.context().clone();
        let read = move || {
            let project = projector(&context, &setting);
            let folded = folded(&frame.view, &turn, &revision).ok_or_else(changed)?;
            let activity = folded.activity(project, offset)?;
            if activity.timeline.is_empty() {
                return Err(changed());
            }
            let (task_id, session_id) = (task, session);
            Ok(TurnActivity { task_id, session_id, turn_id: turn, revision, offset, activity })
        };
        spawn_blocking(read).await.context(Kind::Internal, "The activity could not be read.")?
    }

    pub async fn tool(
        &self,
        task: TaskId,
        session: SessionId,
        read: ToolRead,
    ) -> Result<ToolDetails> {
        let (frame, setting) = self.look(task, session).await?;
        let view = &frame.view;
        let ToolRead { turn, item: asked, result: asked_result } = read;
        let (item, result) = match &turn {
            Some(turn) => {
                let folded = folded(view, turn, &asked.revision).ok_or_else(changed)?;
                let (item, peer) = folded.tool(&asked.id).ok_or_else(changed)?;
                let result = peer.filter(|_| matches!(item.body, Body::Call(_)));
                let same = result.map(|item| &*item.id) == asked_result.as_ref().map(|r| &*r.id);
                let same_turn = asked_result.as_ref().is_none_or(|r| r.revision == asked.revision);
                if !same || !same_turn {
                    return Err(changed());
                }
                (item, result)
            }
            None => {
                let find = |asked: &ToolRef| {
                    let item = view.get(view.position(&asked.id)?)?;
                    (evidence_revision(item) == asked.revision).then_some(item)
                };
                let item = find(&asked).ok_or_else(changed)?;
                let result = asked_result.as_ref().map(|asked| find(asked).ok_or_else(changed));
                (item, result.transpose()?)
            }
        };
        let call = match (&item.body, result.map(|item| &item.body)) {
            (Body::Call(call), Some(Body::Result(result))) if call.call_id != result.call_id => {
                return Err(changed());
            }
            (Body::Call(call), Some(Body::Result(_)) | None) => Some(call),
            (Body::Result(_), None) => None,
            _ => return Err(changed()),
        };
        let project = projector(self.context(), &setting);
        let evidence = |asked: ToolRef, item: &Item| -> Result<Evidence> {
            let record = project.evidence(item, call).ok_or_else(changed)?;
            Ok(Evidence { id: asked.id, revision: asked.revision, record: to_raw_value(&record)? })
        };
        Ok(ToolDetails {
            task_id: task,
            session_id: session,
            turn_id: turn,
            item: evidence(asked, item)?,
            result: asked_result
                .zip(result)
                .map(|(asked, item)| evidence(asked, item))
                .transpose()?,
        })
    }

    /// A page of a text that is too long for its row.
    pub async fn content(
        &self,
        task: TaskId,
        session: SessionId,
        read: ContentRead,
    ) -> Result<Content> {
        let (frame, setting) = self.look(task, session).await?;
        let item = frame.view.position(&read.item).and_then(|at| frame.view.get(at));
        let item = item.ok_or_else(|| {
            Error::not_found("This message is no longer available.").code("no-item")
        })?;
        let text = match (&item.body, read.part) {
            (Body::Call(call), Part::Input) => {
                serde_json::to_string_pretty(&call.input.value())?.into()
            }
            (Body::Result(result), Part::Text) => result.text.as_str().into(),
            (_, Part::Input) | (Body::Call(_), Part::Text) => "".into(),
            _ => {
                let record = projector(self.context(), &setting).message(item, usize::MAX);
                let Record { text, .. } = record;
                text
            }
        };
        let text = match &read.source {
            None => &*text,
            Some(source) => {
                // It may have grown, which is fine. If it was rewritten, parts of
                // both versions must not end up in one text.
                let known = clip_utf16(&text, source.total).text;
                if utf16_len(known) != source.total || revision(known) != source.revision {
                    return Err(changed());
                }
                known
            }
        };
        let rest = from_offset(text, read.offset).ok_or_else(changed)?;
        let page = clip_utf16(rest, PAGE);
        let next = read.offset + utf16_len(page.text);
        Ok(Content {
            item_id: read.item,
            part: read.part,
            offset: read.offset,
            text: page.text.to_owned(),
            next_offset: page.cut.then_some(next),
            total: utf16_len(text),
            revision: read.source.map(|source| source.revision),
        })
    }

    /// A picture or video that a row refers to.
    pub async fn media(
        &self,
        task: TaskId,
        session: SessionId,
        item_id: String,
        media_id: String,
    ) -> Result<Media> {
        let missing = || Error::not_found("This picture is no longer available.").code("no-media");
        let feed = self.feed(task, session, false).await?;
        let (item, setting, saved) = {
            let shown = feed.shown.lock();
            let view = shown.model.view();
            let item = view.position(&item_id).and_then(|at| view.get(at)).cloned();
            (item.ok_or_else(missing)?, shown.setting()?.clone(), shown.saved.clone())
        };
        let index = media_id.parse().map_err(|_| missing())?;
        let source = projector(self.context(), &setting).shown(&item).source(index);
        let source = match source.ok_or_else(missing)? {
            Source::Path(path) => self.file(session, path).await?,
            Source::Image(index) => {
                let image = images(&item).get(index).ok_or_else(missing)?;
                self.image(session, &*setting.harness, saved, &item.id, image).await?
            }
        };
        Ok(Media { item_id, media_id, source })
    }

    async fn image(
        &self,
        session: SessionId,
        harness: &dyn Harness,
        saved: Option<Saved>,
        item: &ItemId,
        image: &Image,
    ) -> Result<String> {
        let (mime, data) = self.image_data(session, harness, saved, item, image).await?;
        Ok(format!("data:{mime};base64,{data}"))
    }

    /// The type and Base64 text of an image, wherever it is kept.
    pub(crate) async fn image_data(
        &self,
        session: SessionId,
        harness: &dyn Harness,
        saved: Option<Saved>,
        item: &ItemId,
        image: &Image,
    ) -> Result<(Arc<str>, Arc<str>)> {
        match image {
            Image::Inline { mime, data } => Ok((mime.clone(), data.clone())),
            Image::File { path, .. } => {
                let path = path.to_string_lossy().into_owned();
                let file = self.context().media.open(session, path).await?;
                Ok((file.content_type.into(), encode(file.bytes).await?.into()))
            }
            Image::Saved { mime, index } => {
                let saved = saved.ok_or_else(|| Error::not_found("This image was not saved."))?;
                let bytes = harness.image(saved, item.clone(), *index).await?;
                Ok((mime.clone(), encode(bytes.into()).await?.into()))
            }
        }
    }

    async fn file(&self, session: SessionId, path: String) -> Result<String> {
        let file = self.context().media.open(session, path).await?;
        let content_type = match file.content_type {
            // The same container. The contract does not know the other name.
            "video/quicktime" => "video/mp4",
            known @ ("image/png" | "image/jpeg" | "image/gif" | "image/webp" | "video/mp4"
            | "video/webm" | "video/ogg") => known,
            _ => {
                return Err(Error::invalid("This kind of file cannot be shown.").code("media-type"));
            }
        };
        Ok(format!("data:{content_type};base64,{}", encode(file.bytes).await?))
    }

    /// The files a turn changed. `turn` is what the desktop calls the exchange:
    /// its prompt, or its first item where there is none.
    pub async fn changes(
        &self,
        task: TaskId,
        session: SessionId,
        turn: String,
        read: ChangesRead,
    ) -> Result<TurnChangesPage> {
        let (frame, setting) = self.look(task, session).await?;
        let view = &frame.view;
        let at = view.position(exchange_of(&turn)).ok_or_else(|| {
            Error::not_found("This reply is no longer available.").code("no-turn")
        })?;
        let range = view.exchange_start(at)..view.exchange_end(at);
        let runs = view.range(range.clone()).map(|item| item.id.clone());
        let exchange = Exchange {
            turn: turn.clone(),
            runs: runs.filter(|id| frame.changes.contains_key(id)).collect(),
            edits: edits(view, range.clone(), &Links::within(view, range)).collect(),
            root: setting.root.to_path_buf(),
        };
        let page = self.context().changes.page(session, exchange, read).await?;
        Ok(TurnChangesPage { turn_id: turn, page })
    }

    async fn look(&self, task: TaskId, session: SessionId) -> Result<(Frame, Setting)> {
        let feed = self.feed(task, session, false).await?;
        let shown = &mut *feed.shown.lock();
        let setting = shown.setting()?.clone();
        Ok((shown.model.frame().0, setting))
    }
}

/// The finished turn that began with this prompt, if it is still what it was.
fn folded<'a>(view: &'a Transcript, prompt: &str, revision: &str) -> Option<Turn<'a>> {
    let start =
        view.position(prompt).filter(|at| view.get(*at).is_some_and(|item| starts(item)))?;
    let range: Range<usize> = start..view.exchange_end(start);
    Turn::new(view, range).filter(|turn| turn.revision() == revision)
}

pub(crate) fn images(item: &Item) -> &[Image] {
    match &item.body {
        Body::User(message) => &message.images,
        Body::Result(result) => &result.images,
        _ => &[],
    }
}

async fn encode(bytes: bytes::Bytes) -> Result<String> {
    if bytes.is_empty() {
        return Err(Error::not_found("This picture is empty.").code("no-media"));
    }
    spawn_blocking(move || BASE64_STANDARD.encode(bytes))
        .await
        .context(Kind::Internal, "The picture could not be read.")
}

fn changed() -> Error {
    Error::conflict("This has changed. Refresh the conversation to see it.").code("content-changed")
}
