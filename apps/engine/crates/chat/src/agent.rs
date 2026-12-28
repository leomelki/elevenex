//! The transcript of a subagent that the harness runs itself.

use crate::{
    chat::Chat,
    feed::projector,
    project::Projector,
    state::{Context, context, work_status},
    text::{cut, line},
    transcript::{Links, Transcript},
    wire::{ROW_TEXT, Record},
};
use base::{Error, Result, SessionId, TaskId};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use harness::{AgentPage, Body, Timeline};
use serde::{Deserialize, Serialize};
use serde_json::value::{RawValue, to_raw_value};
use std::sync::Arc;

const ROWS: usize = 80;
const BYTES: usize = 768 << 10;

/// `SessionChatAgentPage`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentReply {
    agent_id: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    status: &'static str,
    prompt: String,
    model: Option<String>,
    context: Option<Context>,
    items: Vec<Box<RawValue>>,
    before: Option<String>,
    availability: &'static str,
    message: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    history: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reported_message: Option<Reported>,
}
#[derive(Debug, Serialize)]
struct Reported {
    text: String,
    truncated: bool,
}

/// A harness decides how much one of its pages holds, which can be more than we
/// send. So a cursor names its page and, within it, the row to end before.
#[derive(Default, Serialize, Deserialize)]
struct Cursor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    page: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    row: Option<String>,
}
impl Cursor {
    fn read(text: &str) -> Result<Self> {
        let bytes = BASE64_URL_SAFE_NO_PAD.decode(text).ok().filter(|_| text.len() <= 2000);
        bytes
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or_else(|| Error::invalid("Invalid agent history cursor."))
    }
    fn write(&self) -> Result<String> {
        Ok(BASE64_URL_SAFE_NO_PAD.encode(serde_json::to_vec(self)?))
    }
}

impl Chat {
    /// A page of what a subagent of this conversation did, the newest first
    /// without a cursor.
    pub async fn agent(
        &self,
        task: TaskId,
        session: SessionId,
        agent_id: String,
        before: Option<&str>,
    ) -> Result<AgentReply> {
        let cursor = before.map(Cursor::read).transpose()?.unwrap_or_default();
        let feed = self.feed(task, session, false).await?;
        let (setting, saved) = {
            let shown = feed.shown.lock();
            (shown.setting()?.clone(), shown.saved.clone())
        };
        let unavailable =
            || Error::not_found("The history of this agent is not available.").code("no-agent");
        let harness = &setting.harness;
        if !harness.info().can.agents {
            return Err(unavailable());
        }
        let saved = saved.ok_or_else(unavailable)?;
        let page = harness.agent(saved, agent_id.as_str().into(), cursor.page.clone()).await?;
        reply(projector(self.context(), &setting), page, &cursor, agent_id)
    }
}

fn reply(
    project: Projector<'_>,
    page: AgentPage,
    cursor: &Cursor,
    agent_id: String,
) -> Result<AgentReply> {
    let view = Transcript::new(Arc::new(Timeline {
        items: page.items,
        epoch: 0,
        revision: 0,
        bookmark: Box::new(()),
    }));
    let end = match &cursor.row {
        None => view.len(),
        Some(row) => view.position(row).ok_or_else(|| {
            Error::conflict("This history changed. Refresh to read the latest messages.")
                .code("history-moved")
        })?,
    };
    let mut links = Links::at(end);
    let (mut items, mut bytes, mut start) = (Vec::new(), 0, end);
    while start > 0 && items.len() < ROWS {
        let Some(item) = view.get(start - 1) else { break };
        let peer = links.peer(&view, start - 1).and_then(|peer| view.get(peer));
        let call = peer.and_then(|peer| match &peer.body {
            Body::Call(call) => Some(call),
            _ => None,
        });
        // There is no reading of details here, so tools come with theirs.
        let record = project.evidence(item, call).unwrap_or_else(|| {
            // Nor of pictures, which need the conversation they are from.
            Record { media: vec![], editable: false, ..project.message(item, ROW_TEXT) }
        });
        let row = to_raw_value(&record)?;
        bytes += row.get().len();
        if bytes > BYTES && !items.is_empty() {
            break;
        }
        items.push(row);
        start -= 1;
    }
    items.reverse();
    let next = match view.get(start).filter(|_| start > 0) {
        Some(first) => Some(Cursor { page: cursor.page.clone(), row: Some(first.id.to_string()) }),
        None => page.before.map(|page| Cursor { page: Some(page), row: None }),
    };
    let title = line(&page.title, 300);
    let name = page.name.as_deref().and_then(|name| line(name, 160));
    let role = page.role.as_deref().and_then(|role| line(role, 120));
    let title = title.or_else(|| name.clone()).or_else(|| role.clone());
    let title = title.unwrap_or_else(|| "Agent".into());
    let reported = page.reported.filter(|text| !text.trim().is_empty());
    Ok(AgentReply {
        agent_id,
        title: cut(&title, 240),
        agent_name: name,
        role,
        status: work_status(page.status),
        prompt: cut(&page.prompt, 4000),
        model: page.model.as_deref().map(|model| cut(model, 160)),
        context: page.context.and_then(context),
        availability: match (items.is_empty(), page.starting) {
            (false, _) => "available",
            (true, true) => "starting",
            (true, false) => "unavailable",
        },
        items,
        before: next.map(|next| next.write()).transpose()?,
        message: "",
        history: page.partial.then_some("partial"),
        reported_message: reported.map(|text| {
            let short = cut(&text, 4000);
            Reported { truncated: short.len() < text.len(), text: short }
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::{super::testing::*, BYTES, Cursor, ROWS, reply};
    use harness::{AgentPage, ToolKind, WorkStatus};
    use serde_json::{Value, json};

    fn page(count: usize) -> AgentPage {
        let mut items = vec![item("p", 0, user("Look"))];
        for n in 0..count {
            let id = format!("c{n}");
            items.push(item(&id, 1, call(&id, ToolKind::Shell, &json!({ "command": "ls" }))));
            items.push(item(&format!("{id}:r"), 1, result(&id, &"o".repeat(20_000), Some(0))));
        }
        AgentPage {
            agent_id: "a".into(),
            title: String::new(),
            name: Some("Atlas".into()),
            role: None,
            status: WorkStatus::Running,
            prompt: "Look".into(),
            model: None,
            context: None,
            items,
            before: None,
            starting: false,
            partial: false,
            reported: Some("r".repeat(5_000)),
        }
    }

    #[test]
    fn a_page_of_the_harness_that_is_too_large_is_read_in_parts() {
        let (mut cursor, mut seen, mut parts) = (Cursor::default(), Vec::new(), 0);
        loop {
            let reply = reply(projector(), page(100), &cursor, "a".into()).unwrap();
            let bytes: usize = reply.items.iter().map(|row| row.get().len()).sum();
            assert!(reply.items.len() <= ROWS && bytes <= BYTES);
            let rows = reply.items.iter().map(|row| {
                let row: Value = serde_json::from_str(row.get()).unwrap();
                row["id"].as_str().unwrap().to_owned()
            });
            seen.splice(0..0, rows);
            parts += 1;
            match reply.before {
                Some(before) => cursor = Cursor::read(&before).unwrap(),
                None => break,
            }
        }
        assert_eq!((seen.len(), seen[0].as_str(), parts > 2), (201, "p", true));
        assert!(Cursor::read("not a cursor").is_err());
        let gone = Cursor { page: None, row: Some("gone".into()) };
        assert!(reply(projector(), page(1), &gone, "a".into()).is_err());
    }

    #[test]
    fn tools_come_with_their_evidence_and_reports_with_their_end() {
        let reply = reply(projector(), page(1), &Cursor::default(), "a".into()).unwrap();
        let rows = serde_json::to_value(&reply.items).unwrap();
        assert_eq!(rows[1]["input"], r#"{"command":"ls"}"#);
        assert_eq!(rows[2]["execution"]["exitCode"], 0);
        assert_eq!((&rows[2]["truncated"], rows[0].get("editable")), (&json!(true), None));
        assert_eq!(reply.title, "Atlas");
        assert!(reply.reported_message.is_some_and(|report| report.truncated));
    }
}
