//! What Claude Code's runtime reports in system messages, live and saved.

use crate::{
    record::{Attachment, Record},
    words::{self, Said, notice},
};
use harness::{Notice, NoticeKind, Tone};
use serde::Deserialize;
use std::borrow::Cow;

/// `line` is the whole message, for the fields only some subtypes have.
pub fn read(record: &Record<'_>, line: &[u8]) -> Option<Notice> {
    let subtype = record.subtype?;
    if subtype == "local_command" {
        return command(record);
    }
    system(subtype, &serde_json::from_slice(line).ok()?)
}

/// The transcript wraps a command and its output in tags.
fn command(record: &Record<'_>) -> Option<Notice> {
    let text: Cow<'_, str> = serde_json::from_str(record.content?.get()).ok()?;
    let Said::Notice(notice) = words::read(&text, None, false) else { return None };
    match record.command.as_ref().and_then(|run| run.command.as_deref()) {
        Some(command) => words::command_output(&notice.detail, Some(command), notice.tone),
        None => Some(notice),
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct System<'a> {
    #[serde(borrow)]
    content: Option<Cow<'a, str>>,
    level: Option<&'a str>,
    direction: Option<&'a str>,
    #[serde(borrow, alias = "originalModel")]
    original_model: Option<Cow<'a, str>>,
    #[serde(borrow, alias = "fallbackModel")]
    fallback_model: Option<Cow<'a, str>>,
    #[serde(alias = "compactMetadata")]
    compact_metadata: Option<Compaction>,
}
#[derive(Deserialize)]
struct Compaction {
    #[serde(alias = "preTokens")]
    pre_tokens: Option<u64>,
    #[serde(alias = "postTokens")]
    post_tokens: Option<u64>,
}

fn system(subtype: &str, data: &System<'_>) -> Option<Notice> {
    let content = data.content.as_deref().map(words::plain).unwrap_or_default();
    let content = content.trim();
    match subtype {
        "compact_boundary" => {
            let tokens = data.compact_metadata.as_ref();
            let detail = match tokens.map(|tokens| (tokens.pre_tokens, tokens.post_tokens)) {
                Some((Some(before), Some(after))) => format!("{before} → {after} tokens"),
                Some((Some(before), None)) => format!("{before} tokens before"),
                _ => String::new(),
            };
            Some(notice(NoticeKind::Compaction, Tone::Info, "Context compacted", &detail))
        }
        // Quieter levels are only shown in Claude Code's own verbose view.
        "informational" if matches!(data.level, Some("warning" | "suggestion")) => {
            let tone = if data.level == Some("warning") { Tone::Warning } else { Tone::Info };
            let (title, detail) = headline(content)?;
            Some(notice(NoticeKind::Notification, tone, title, detail))
        }
        "model_refusal_fallback" => {
            let title = match (data.direction, &data.fallback_model, &data.original_model) {
                (Some("revert"), _, Some(model)) => format!("Back to {model}"),
                (_, Some(model), _) => format!("Switched to {model}"),
                _ => "Switched model".into(),
            };
            Some(notice(NoticeKind::Model, Tone::Warning, title, content))
        }
        "model_refusal_no_fallback" => {
            let title = "The model declined this request";
            Some(notice(NoticeKind::Model, Tone::Warning, title, content))
        }
        "scheduled_task_fire" => {
            Some(notice(NoticeKind::Notification, Tone::Info, "Scheduled task", content))
        }
        _ => None,
    }
}

/// Hooks report their failures only in the transcript under an id that can be
/// found again, so they are read from there and not from the live stream.
pub fn hook(attachment: &Attachment<'_>) -> Option<Notice> {
    let (title, tone) = match attachment.kind {
        "hook_blocking_error" => ("Blocked by a hook", Tone::Warning),
        "hook_non_blocking_error" | "hook_error_during_execution" => ("Hook failed", Tone::Danger),
        "hook_stopped_continuation" => ("Stopped by a hook", Tone::Warning),
        _ => return None,
    };
    let text = attachment
        .blocking
        .as_ref()
        .and_then(|error| error.text.as_deref())
        .or(attachment.stderr.as_deref())
        .or(attachment.message.as_deref())
        .unwrap_or_default();
    let mut detail = attachment.hook.as_deref().unwrap_or_default().to_owned();
    crate::reader::join(&mut detail, &words::plain(text));
    Some(notice(NoticeKind::Hook, tone, title, &detail))
}

/// A short first line stands alone; anything longer goes below a title.
fn headline(content: &str) -> Option<(&str, &str)> {
    let (first, rest) = content.split_once('\n').unwrap_or((content, ""));
    match first.len() {
        0 => None,
        1..=200 => Some((first, rest)),
        _ => Some(("Notice from Claude Code", content)),
    }
}
