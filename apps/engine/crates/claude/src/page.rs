//! A subagent's own transcript, a page at a time.
//!
//! Each agent has a file next to the conversation that started it:
//! `<conversation id>/subagents/agent-<agent id>.jsonl`, with a small
//! description beside it. Being there is what makes it this conversation's.

use crate::{
    Inner,
    agents::valid_id,
    locate::missing,
    transcript::{self, Transcript, read_error},
};
use base::{Error, Result, Weighted};
use harness::{AgentPage, Saved, WorkStatus};
use parking_lot::Mutex;
use serde::Deserialize;
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

const ITEMS: usize = 200;
const BYTES: usize = 2 << 20;
/// Transcripts kept open, so that watching a running agent reads only news.
const OPEN: usize = 32 << 20;

pub struct Pages(Mutex<Weighted<PathBuf, transcript::Shared>>);
impl Default for Pages {
    fn default() -> Self {
        Self(Mutex::new(Weighted::new(OPEN)))
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Description {
    agent_type: Option<String>,
    description: Option<String>,
    name: Option<String>,
    model: Option<String>,
    finished: Option<bool>,
}

impl Inner {
    pub async fn agent(
        self: &Arc<Self>,
        saved: Saved,
        agent: Arc<str>,
        before: Option<String>,
    ) -> Result<AgentPage> {
        let home = self.home(&saved).await?;
        let status = self
            .known
            .running(&saved.native_id)
            .and_then(|running| running.state.lock().tasks.status(&agent));
        let inner = self.clone();
        crate::blocking(move || {
            if !valid_id(&agent) {
                return Err(unknown());
            }
            let main = home.find(&saved.native_id, &saved.cwd).ok_or_else(missing)?;
            let Some(file) = find(&main, &saved.native_id, &agent) else {
                // It is listed as running before it writes anything.
                let status = status.filter(|status| *status == WorkStatus::Running);
                return status.map(|status| starting(agent, status)).ok_or_else(unknown);
            };
            inner.pages.read(&file, agent, status, before.as_deref())
        })
        .await
    }
}

impl Pages {
    fn read(
        &self,
        file: &Path,
        agent: Arc<str>,
        status: Option<WorkStatus>,
        before: Option<&str>,
    ) -> Result<AgentPage> {
        let known = self.0.lock().get(file).cloned();
        let shared = known.unwrap_or_else(|| {
            Arc::new(Mutex::new(Transcript::new(file.to_owned(), Some(agent.clone()))))
        });
        let mut transcript = shared.lock();
        transcript.refresh().map_err(read_error)?;
        let items = transcript.items();
        let weight = items.iter().map(|item| item.weight()).sum();
        self.0.lock().insert(file.to_owned(), shared.clone(), weight);

        let prompt = transcript.assignment().unwrap_or_default().to_owned();
        let first = usize::from(transcript.assignment().is_some());
        let (epoch, _) = transcript.version();
        let end = match before {
            None => items.len(),
            Some(cursor) => cursor
                .split_once(':')
                .and_then(|(read, index)| Some((read.parse::<u64>().ok()?, index.parse().ok()?)))
                .filter(|(read, index)| *read == epoch && (first..=items.len()).contains(index))
                .map(|(_, index)| index)
                .ok_or_else(|| {
                    Error::conflict("This page is no longer available. Start from the end again.")
                        .code("cursor-expired")
                })?,
        };
        let (mut start, mut bytes) = (end, 0);
        while start > first && end - start < ITEMS && bytes < BYTES {
            start -= 1;
            bytes += items[start].weight();
        }

        let about: Description = fs::read(file.with_extension("meta.json"))
            .ok()
            .and_then(|text| serde_json::from_slice(&text).ok())
            .unwrap_or_default();
        let finished = about.finished == Some(true);
        Ok(AgentPage {
            agent_id: agent,
            title: about
                .description
                .or_else(|| prompt.lines().next().map(|line| base::clip(line, 120).text.to_owned()))
                .unwrap_or_else(|| "Agent".into()),
            name: about.name,
            role: about.agent_type,
            // Without the process that ran it, only a normal end is on record.
            status: status.unwrap_or(match finished {
                true => WorkStatus::Completed,
                false => WorkStatus::Unavailable,
            }),
            prompt,
            model: about.model,
            context: None,
            items: items[start..end].to_vec(),
            before: (start > first).then(|| format!("{epoch}:{start}")),
            starting: items.is_empty(),
            partial: false,
            reported: None,
        })
    }
}

fn starting(agent_id: Arc<str>, status: WorkStatus) -> AgentPage {
    AgentPage {
        agent_id,
        title: "Agent".into(),
        name: None,
        role: None,
        status,
        prompt: String::new(),
        model: None,
        context: None,
        items: vec![],
        before: None,
        starting: true,
        partial: false,
        reported: None,
    }
}

fn unknown() -> Error {
    Error::not_found("This agent is not part of this conversation.").code("agent-unknown")
}

/// The file with an agent's messages. Before agents had their own folder their
/// files lay beside the conversation's, and before that in it.
fn find(main: &Path, conversation: &str, agent: &str) -> Option<PathBuf> {
    let name = format!("agent-{agent}.jsonl");
    if let Some(file) = search(&main.with_extension("").join("subagents"), &name, 4) {
        return Some(file);
    }
    let beside = main.with_file_name(&name);
    contains(&beside, &format!("\"sessionId\":\"{conversation}\"")).ok()?.then_some(beside).or_else(
        || contains(main, &format!("\"agentId\":\"{agent}\"")).ok()?.then(|| main.to_owned()),
    )
}

/// Workflows group their agents in further folders.
pub fn search(folder: &Path, name: &str, depth: usize) -> Option<PathBuf> {
    let file = folder.join(name);
    if file.is_file() {
        return Some(file);
    }
    let folders = fs::read_dir(folder).ok().filter(|_| depth > 0)?;
    folders
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .find_map(|entry| search(&entry.path(), name, depth - 1))
}

fn contains(file: &Path, text: &str) -> io::Result<bool> {
    match fs::read(file) {
        Ok(content) => Ok(memchr::memmem::find(&content, text.as_bytes()).is_some()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}
