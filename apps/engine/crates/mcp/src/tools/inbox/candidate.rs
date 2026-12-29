//! A result authorizes a pair of immutable trees. Never consult a participant's
//! current files for the contents, accept object ids from the model, or follow
//! links out of the candidate.

use super::{Id, Me, Text};
use crate::{
    args::{Within, args, wrong},
    tool::{Effect, Tool},
};
use base::{Error, Result};
use git::{FileChange, FileDiff, RepoPath, Repository};
use serde_json::{Value, json};

pub(super) fn tool() -> Tool {
    Tool::new(
        "inspect_candidate",
        Effect::Reads,
        "List changes in an authorized result against its actual base. With path, read the submitted file (the old file for a deletion). Reads a frozen version without touching anyone's working files.",
        inspect,
    )
}

args! { Inspect {
    result: Id = "Result event id from context.",
    path: Option<Text<4096>> = "One changed path from the listing.",
    offset: Option<Within<0, 2_097_152>> = "Continue with next from the same result and path.",
} }

async fn inspect(me: Me, args: Inspect) -> Result<Value> {
    let result = args.result.0 as i64;
    let sessions = &me.engine.sessions;
    let binding = sessions.inbox_candidate(me.id, result).await?;
    let (task, base, candidate) = &binding;
    let reader = me.engine.work.candidate_reader(*task, candidate.parse()?).await?;
    let repository = reader.repository();
    let comparison = repository.compare(base.parse()?, candidate.parse()?).await?;
    let offset = args.offset.map_or(0, |offset| offset.0 as usize);
    let mut answer = if let Some(path) = args.path {
        RepoPath::parse(&path.0)?;
        let file = comparison.file(&path.0).ok_or_else(|| {
            Error::not_found("Choose a changed path listed for this result.").code("missing-change")
        })?;
        contents(repository, file, offset).await?
    } else {
        let files = &comparison.files;
        let mut page = Vec::new();
        let mut bytes = 0;
        for file in files.iter().skip(offset).take(50) {
            bytes += file.path.bytes().len() + file.from.as_ref().map_or(0, |p| p.bytes().len());
            if bytes > 32_768 {
                if page.is_empty() {
                    return Err(Error::too_large("This path is too long to display."));
                }
                break;
            }
            page.push(json!({
                "path": file.path, "from": file.from, "status": file.kind, "lines": file.lines,
            }));
        }
        let next = offset + page.len();
        json!({
            "files": page, "total": comparison.total,
            "truncated": comparison.total > files.len(), "next": (next < files.len()).then_some(next),
        })
    };
    // Permission may have changed during a long Git comparison.
    if sessions.inbox_candidate(me.id, result).await? != binding {
        return Err(super::denied());
    }
    answer["result"] = result.into();
    answer["base"] = json!(base);
    answer["candidate"] = json!(candidate);
    Ok(answer)
}

async fn contents(repository: &Repository, file: &FileChange, offset: usize) -> Result<Value> {
    const LIMIT: u64 = 2 * 1024 * 1024;
    let mut page = json!({
        "path": file.path, "from": file.from, "status": file.kind,
        "mode": file.new.or(file.old).map(|entry| format!("{:o}", entry.mode)),
    });
    match repository.file_diff(file, LIMIT).await? {
        FileDiff::Text(diff) => {
            let side = if file.new.is_some() { &diff.new } else { &diff.old };
            let bytes =
                side.bytes().get(offset..).ok_or_else(|| wrong("Invalid offset.".into()))?;
            // Validate just the requested window plus one partial character.
            let end = bytes.len().min(24_000);
            let text = match std::str::from_utf8(&bytes[..end]) {
                Ok(text) => text,
                Err(error) if error.error_len().is_none() && end < bytes.len() => {
                    std::str::from_utf8(&bytes[..error.valid_up_to()]).unwrap_or_default()
                }
                Err(_) => {
                    return Err(wrong("Use the returned offset on a UTF-8 text file.".into()));
                }
            };
            if text.len() < bytes.len() {
                page["next"] = (offset + text.len()).into();
            }
            page["text"] = text.into();
        }
        FileDiff::Binary { .. } => page["notice"] = "Binary file.".into(),
        FileDiff::TooLarge(_) => page["notice"] = "File exceeds the 2 MiB inspection limit.".into(),
        FileDiff::Lfs { .. } => page["notice"] = "Git LFS content was not downloaded.".into(),
        FileDiff::Submodule { .. } => page["notice"] = "Submodule contents are separate.".into(),
    }
    Ok(page)
}
