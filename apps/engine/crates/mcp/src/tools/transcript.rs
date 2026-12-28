//! Reading what was said and done in a conversation.

use super::{
    Me,
    shape::{when, yes},
};
use crate::{
    args::{Within, args, words, wrong},
    tool::{Effect, Tool},
};
use base::{Error, Result, SessionId, clip};
use chat::Transcript;
use harness::{Body, Item, NoticeKind, Phase, ToolCall, UserMessage};
use serde_json::{Value, json};
use session::{Envelope, Purpose, Status};

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "read_session",
            Effect::Reads,
            "Read a conversation, the latest part first. `older` and `newer` in the reply continue from there; `newer` also works later, for what has been added.",
            read,
        ),
        Tool::new(
            "grep_session",
            Effect::Reads,
            "Find text in everything a conversation said and did, in any letter case, newest first. Read around a match with read_session.",
            grep,
        ),
    ]
}

words!(
    /// How much of the work between question and answer is shown.
    Detail {
        Messages = "messages",
        Steps = "steps",
        Full = "full",
    }
);

args! { Read {
    session_id: SessionId = "",
    older: Option<String> = "Continue towards the beginning.",
    newer: Option<String> = "Continue towards the end.",
    around: Option<String> = "The surroundings of this message id.",
    detail: Option<Detail> = "messages: what was asked and answered. steps: also a line for each tool call. full: also inputs and outputs. messages if omitted.",
    ids: bool = "Show message ids, for fork_session.",
    max_chars: Option<Within<1000, 48_000>> = "12000 if omitted.",
} }

async fn read(me: Me, args: Read) -> Result<Value> {
    let row = me.engine.sessions.row(args.session_id).await?;
    let said = me.engine.chat.transcript(row.id).await?;
    let detail = args.detail.unwrap_or(Detail::Messages);
    let room = args.max_chars.map_or(12_000, |most| most.0 as usize);
    let place = |id: &str| {
        said.position(id).ok_or_else(|| {
            Error::conflict("This place is gone: the history was rewritten. Read again without it.")
                .code("stale-cursor")
        })
    };
    let mut page = Page { said: &said, detail, ids: args.ids, from: 0, to: 0, parts: vec![] };
    match (&args.older, &args.newer, &args.around) {
        (None, None, None) => page.back(said.len(), room),
        (Some(id), None, None) => page.back(place(id)?, room),
        (None, Some(id), None) => page.on(place(id)? + 1, room),
        (None, None, Some(id)) => {
            let at = place(id)?;
            page.back(at, room / 3);
            page.on(at, room - room / 3);
        }
        _ => return Err(wrong("Use only one of older, newer and around.".into())),
    }
    let turns = said.range(page.from..page.to).filter(|item| item.starts_turn()).count();
    let running = matches!(row.status, Status::Running | Status::Waiting);
    // What is still being written has to be read again.
    let end = if running && page.to == said.len() { page.to.saturating_sub(1) } else { page.to };
    let at = |index: usize| said.get(index).map(|item| item.id.to_string());
    Ok(json!({
        "sessionId": row.id,
        "name": row.name,
        "text": page.parts.join("\n\n"),
        "returnedTurns": turns,
        "running": yes(running),
        "older": Some(page.from).filter(|from| *from > 0).and_then(at),
        "newer": end.checked_sub(1).and_then(at),
        "more": yes(page.to < said.len()),
    }))
}

/// A stretch of a transcript as text. `from` and `to` are the items it covers,
/// also those that are not shown.
struct Page<'a> {
    said: &'a Transcript,
    detail: Detail,
    ids: bool,
    from: usize,
    to: usize,
    parts: Vec<String>,
}

impl Page<'_> {
    /// As much as fits of what is before `end`.
    fn back(&mut self, end: usize, mut room: usize) {
        (self.from, self.to) = (end, end);
        let mut hidden = 0;
        for at in (0..end).rev() {
            match self.show(at) {
                None => hidden += usize::from(self.is_step(at)),
                Some(part) => {
                    let Some(part) = fit(part, &mut room, self.parts.is_empty()) else { break };
                    self.parts.extend(steps(hidden));
                    hidden = 0;
                    self.parts.push(part);
                }
            }
            self.from = at;
        }
        self.parts.extend(steps(hidden));
        self.parts.reverse();
    }

    /// As much as fits from `start` on, after what is here already.
    fn on(&mut self, start: usize, mut room: usize) {
        if self.parts.is_empty() {
            self.from = start.min(self.said.len());
        }
        self.to = start.min(self.said.len());
        let before = self.parts.len();
        let mut hidden = 0;
        for at in start..self.said.len() {
            match self.show(at) {
                None => hidden += usize::from(self.is_step(at)),
                Some(part) => {
                    let first = self.parts.len() == before;
                    let Some(part) = fit(part, &mut room, first) else { break };
                    self.parts.extend(steps(hidden));
                    hidden = 0;
                    self.parts.push(part);
                }
            }
            self.to = at + 1;
        }
        self.parts.extend(steps(hidden));
    }

    fn is_step(&self, at: usize) -> bool {
        self.said.get(at).is_some_and(|item| matches!(item.body, Body::Call(_)))
    }

    fn show(&self, at: usize) -> Option<String> {
        let item = self.said.get(at)?;
        let shown = match (&item.body, self.detail) {
            (Body::User(message), _) => user(message),
            (Body::Assistant { text, phase, .. }, detail) => {
                let shown = !text.trim().is_empty()
                    && (detail != Detail::Messages
                        || (*phase != Some(Phase::Commentary) && self.is_last_word(at)));
                format!("Agent: {}", shown.then_some(text.trim())?)
            }
            (Body::Error { text }, _) => format!("Error: {}", text.trim()),
            (Body::Notice(notice), detail) => {
                let shown = detail != Detail::Messages || notice.kind == NoticeKind::Interruption;
                format!("({})", shown.then_some(&notice.title)?)
            }
            (Body::Call(call), Detail::Steps) => format!("- {}: {}", call.title, brief(call)),
            (Body::Call(call), Detail::Full) => {
                format!("- {} {}", call.title, cut(call.input.as_str(), 3_000))
            }
            (Body::Result(result), Detail::Steps) if result.failed => {
                format!("  failed: {}", cut(result.text.trim(), 300))
            }
            (Body::Result(result), Detail::Full) => {
                let how = if result.failed { "failed" } else { "result" };
                format!("  {how}: {}", cut(result.text.trim(), 6_000))
            }
            (Body::Call(_) | Body::Result(_) | Body::Thinking { .. }, _) => return None,
        };
        Some(if self.ids { format!("[{}] {shown}", item.id) } else { shown })
    }

    /// Whether the agent says nothing more before the next prompt.
    fn is_last_word(&self, at: usize) -> bool {
        let rest = self.said.range(at + 1..self.said.len());
        rest.take_while(|item| !item.starts_turn()).all(|item| match &item.body {
            Body::Assistant { text, phase, .. } => {
                *phase == Some(Phase::Commentary) || text.trim().is_empty()
            }
            _ => true,
        })
    }
}

/// What still fits. The first part is cut rather than left out.
fn fit(part: String, room: &mut usize, first: bool) -> Option<String> {
    if part.len() <= *room {
        *room -= part.len();
        return Some(part);
    }
    first.then(|| {
        let shown = cut(&part, *room);
        *room = 0;
        shown
    })
}
fn steps(count: usize) -> Option<String> {
    (count > 0).then(|| format!("({count} {})", if count == 1 { "step" } else { "steps" }))
}
fn cut(text: &str, most: usize) -> String {
    let shown = clip(text, most);
    if !shown.cut {
        return shown.text.to_owned();
    }
    format!("{} [… {} more characters]", shown.text, text[shown.text.len()..].chars().count())
}

fn user(message: &UserMessage) -> String {
    let envelope = Envelope::decode(&message.text);
    if !envelope.updates.is_empty() {
        let news = envelope.updates.iter().map(|update| {
            let outcome = json!(update.outcome);
            let outcome = outcome.as_str().unwrap_or_default();
            format!("session {} {outcome}: {}", update.session, cut(&update.reply, 600))
        });
        return format!("News of delegated work: {}", news.collect::<Vec<_>>().join("\n"));
    }
    let who = match &envelope.from {
        None => "User".to_owned(),
        Some(from) if from.purpose == Purpose::Assignment => {
            format!("Assignment from session {}", from.session)
        }
        Some(from) => format!("Message from session {}", from.session),
    };
    let mut shown = format!("{who}: {}", envelope.text.trim());
    if !message.images.is_empty() {
        shown.push_str(&format!(" [{} images]", message.images.len()));
    }
    for file in &envelope.attachments {
        shown.push_str(&format!(" [file {}]", file.path));
    }
    shown
}

/// The one argument that says most.
fn brief(call: &ToolCall) -> String {
    let input = call.input.value();
    let telling =
        ["command", "file_path", "pattern", "url", "query", "description", "prompt", "tool"];
    let found = telling.iter().find_map(|name| input[*name].as_str());
    let line = found.map_or_else(|| call.input.as_str().to_owned(), str::to_owned);
    cut(line.split_whitespace().collect::<Vec<_>>().join(" ").as_str(), 200)
}

/// Requests and answers at the end of a conversation, for one that is told
/// about it.
pub(super) fn gist(said: &Transcript) -> String {
    const ROOM: usize = 8_000;
    let mut page =
        Page { said, detail: Detail::Messages, ids: false, from: 0, to: 0, parts: vec![] };
    page.back(said.len(), ROOM);
    if page.parts.is_empty() {
        return "Nothing was said yet.".into();
    }
    page.parts.join("\n\n")
}

args! { Grep {
    session_id: SessionId = "",
    query: String = "Literal text.",
    limit: Option<Within<1, 50>> = "20 if omitted.",
    older: Option<String> = "Continue a search towards the beginning.",
} }

async fn grep(me: Me, args: Grep) -> Result<Value> {
    if args.query.trim().chars().count() < 2 {
        return Err(wrong("`query` needs at least two characters.".into()));
    }
    let id = me.engine.sessions.row(args.session_id).await?.id;
    let said = me.engine.chat.transcript(id).await?;
    let limit = args.limit.map_or(20, |limit| limit.0 as usize);
    // A transcript can be a hundred megabytes.
    let search = tokio::task::spawn_blocking(move || {
        let end = match &args.older {
            None => said.len(),
            Some(id) => said.position(id).ok_or_else(|| {
                Error::conflict("This place is gone: the history was rewritten. Search again.")
                    .code("stale-cursor")
            })?,
        };
        let needle = Needle::new(&args.query);
        let mut matches = Vec::new();
        let mut last = None;
        for item in said.range(0..end).rev() {
            let Some(found) = found(item, &needle) else { continue };
            if matches.len() == limit {
                last = matches.last().and_then(|found: &Value| found["id"].as_str());
                break;
            }
            matches.push(found);
        }
        let older = last.map(ToOwned::to_owned);
        Ok(json!({ "sessionId": id, "matches": matches, "older": older }))
    });
    search.await.map_err(|error| Error::internal("The search stopped.").source_error(error))?
}

fn found(item: &Item, needle: &Needle) -> Option<Value> {
    let decoded;
    let (who, text) = match &item.body {
        Body::User(message) => {
            decoded = Envelope::decode(&message.text).text;
            ("user", decoded.as_str())
        }
        Body::Assistant { text, .. } => ("agent", text.as_str()),
        Body::Error { text } => ("error", text.as_str()),
        Body::Call(call) => (&*call.title, call.input.as_str()),
        Body::Result(result) => ("result", result.text.as_str()),
        Body::Thinking { .. } | Body::Notice(_) => return None,
    };
    let at = needle.find(text)?;
    Some(json!({ "id": &*item.id, "at": when(item.at), "in": who, "text": around(text, at) }))
}

/// The line it is in, or as much of that as helps.
fn around(text: &str, at: usize) -> String {
    const BEFORE: usize = 80;
    const LENGTH: usize = 280;
    let line = text[..at].rfind('\n').map_or(0, |end| end + 1);
    let start = text.ceil_char_boundary(line.max(at.saturating_sub(BEFORE)));
    let shown = clip(&text[start..], LENGTH).text;
    let end = shown[at - start..].find('\n').map_or(shown.len(), |end| at - start + end);
    shown[..end].trim_end().to_owned()
}

/// Finds text in any letter case without copying what it searches.
struct Needle {
    lower: String,
    first: Option<(u8, u8)>,
}
impl Needle {
    fn new(text: &str) -> Self {
        let lower = text.to_lowercase();
        let first = lower.bytes().next().filter(|_| lower.is_ascii());
        Self { first: first.map(|byte| (byte, byte.to_ascii_uppercase())), lower }
    }
    fn find(&self, text: &str) -> Option<usize> {
        let Some((small, large)) = self.first else {
            return text.char_indices().map(|(at, _)| at).find(|at| self.is_at(&text[*at..]));
        };
        let (bytes, length) = (text.as_bytes(), self.lower.len());
        memchr::memchr2_iter(small, large, bytes).find(|at| {
            bytes
                .get(*at..at + length)
                .is_some_and(|part| part.eq_ignore_ascii_case(self.lower.as_bytes()))
        })
    }
    fn is_at(&self, text: &str) -> bool {
        let mut chars = text.chars().flat_map(char::to_lowercase);
        self.lower.chars().all(|wanted| chars.next() == Some(wanted))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_text_in_any_case_and_shows_its_line() {
        let text = "first line\nThe Größe of DB_Url matters\nlast";
        for (query, found) in
            [("db_url", true), ("GRÖSSE", false), ("GRÖßE", true), ("urls", false)]
        {
            let at = Needle::new(query).find(text);
            assert_eq!(at.is_some(), found, "{query}");
            if let Some(at) = at {
                assert_eq!(around(text, at), "The Größe of DB_Url matters");
            }
        }
        let long = format!("{}é needle {}", "é".repeat(500), "x".repeat(500));
        let shown = around(&long, Needle::new("needle").find(&long).unwrap());
        assert!(shown.contains("needle") && shown.len() <= 280, "{shown}");
    }
}
