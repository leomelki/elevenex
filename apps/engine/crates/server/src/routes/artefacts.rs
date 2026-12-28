//! Documents that agents saved for the person to read.

use crate::{
    app::App,
    web::{Access, Answer, Call, Route},
};
use base::{Context, Error, Kind, Result, TaskId};
use base64::{Engine, prelude::BASE64_STANDARD};
use files::{Artefact, Format, Page};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub fn routes() -> Vec<Route> {
    let native = Access::Native;
    vec![
        Route::get("/api/desktop-workspace/tasks/{task}/artefacts", native, list),
        Route::get("/api/desktop-workspace/tasks/{task}/artefacts/{name}", native, read),
        Route::get(
            "/api/desktop-workspace/tasks/{task}/artefacts/{name}/versions",
            native,
            versions,
        ),
    ]
}

#[derive(Deserialize)]
struct After {
    after: Option<i64>,
}

/// `TaskArtefactPage`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct List {
    task_id: TaskId,
    #[serde(flatten)]
    page: Page,
}

async fn list(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task_id, After { after }) = (call.task()?, call.query()?);
    Answer::json(&List { task_id, page: app.artefacts.list(task_id, after).await? })
}

async fn versions(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task_id, After { after }) = (call.task()?, call.query()?);
    Answer::json(&List {
        task_id,
        page: app.artefacts.revisions(task_id, call.name()?, after).await?,
    })
}

/// A document as one reply: pages load nothing from anywhere else.
#[derive(Serialize)]
struct Document {
    artefact: Artefact,
    /// Text, or a picture as a `data:` URL.
    content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    bundle: Option<Bundle>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bundle {
    entry_page: String,
    files: Vec<Bundled>,
}
#[derive(Serialize)]
struct Bundled {
    path: String,
    base64: String,
}

async fn read(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        revision: Option<u32>,
    }
    let Asked { revision } = call.query()?;
    let artefacts = &app.artefacts;
    let artefact = artefacts.find(call.task()?, call.name()?, revision).await?;
    let entry = artefacts.contents(&artefact, None).await?;
    let mut rest = Vec::new();
    for file in artefact.files.iter().skip(1) {
        rest.push((file.path.clone(), artefacts.contents(&artefact, Some(&file.path)).await?));
    }
    let write = move || {
        let content = match artefact.format {
            Format::Image => {
                format!(
                    "data:{};base64,{}",
                    entry.content_type,
                    BASE64_STANDARD.encode(&entry.bytes)
                )
            }
            _ => String::from_utf8(entry.bytes.into()).map_err(|error| {
                Error::internal("This document is damaged.").source_error(error)
            })?,
        };
        let files: Vec<_> = rest
            .into_iter()
            .map(|(path, file)| Bundled { path, base64: BASE64_STANDARD.encode(&file.bytes) })
            .collect();
        let entry_page = artefact.files.first().map(|file| file.path.clone());
        let bundle =
            entry_page.filter(|_| !files.is_empty()).map(|entry_page| Bundle { entry_page, files });
        Answer::json(&Document { artefact, content, bundle })
    };
    tokio::task::spawn_blocking(write)
        .await
        .context(Kind::Internal, "This document was not read.")?
}
