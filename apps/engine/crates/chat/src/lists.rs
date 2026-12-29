//! What can be chosen: commands to type and models to use.

use crate::{
    chat::Chat,
    state::{self, CatalogReply},
    text::cut,
};
use base::{Error, Result, SessionId, TaskId};
use rustc_hash::FxHashSet;
use serde::Serialize;

const COMMANDS: usize = 256;
const DESCRIPTION: usize = 400;

/// `SessionChatSlashReply`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commands {
    task_id: TaskId,
    session_id: SessionId,
    provider: String,
    items: Vec<CommandRef>,
}
#[derive(Debug, Serialize)]
struct CommandRef {
    /// As it is listed, with a slash.
    label: String,
    /// As it is typed.
    token: String,
    kind: &'static str,
    description: String,
}

impl Chat {
    /// Commands and skills of the agent in this conversation's checkout.
    pub async fn commands(
        &self,
        task: TaskId,
        session: SessionId,
        provider: &str,
    ) -> Result<Commands> {
        let now = self.0.options.sessions.snapshot(session).await?;
        if now.task != task || now.archived || *now.harness != *provider {
            return Err(
                Error::conflict("The conversation or its agent changed.").code("stale-harness")
            );
        }
        // Slash discovery can start a provider in the project's environment.
        // A managed checkout may only be entered by its confined launch.
        let sessions = &self.0.options.sessions;
        if sessions.inbox_access(session).await?.is_some()
            || sessions.inbox_task_managed(task).await?
        {
            return Ok(Commands {
                task_id: task,
                session_id: session,
                provider: provider.to_owned(),
                items: vec![],
            });
        }
        let harness = self.0.options.harness(provider)?;
        let place = self.0.options.workplace.place(task).await?;
        let mut seen = FxHashSet::default();
        let mut items = Vec::new();
        for command in harness.commands(place.cwd).await? {
            let kind = match command.kind {
                // Built in to the agent's own terminal, where they mostly act.
                "builtin" => "command",
                kind => kind,
            };
            let label = format!("/{}", command.name);
            if command.name.len() > 160
                || !is_command_name(&command.name)
                || !seen.insert(command.name)
            {
                continue;
            }
            items.push(CommandRef {
                token: label.clone(),
                label,
                kind,
                description: cut(&command.description, DESCRIPTION),
            });
            if items.len() == COMMANDS {
                break;
            }
        }
        Ok(Commands { task_id: task, session_id: session, provider: provider.to_owned(), items })
    }

    /// The models a harness offers. `refresh` asks the agent itself again.
    pub async fn catalog(&self, provider: &str, refresh: bool) -> Result<CatalogReply> {
        let harness = self.0.options.harness(provider)?;
        let catalog = self.0.catalog(&**harness, refresh).await?;
        let presets = self.0.options.sessions.presets().await?.value;
        let preset = presets.defaults.get(provider).and_then(|id| presets.get(id));
        let start = preset.map(|preset| &preset.selection);
        Ok(state::catalog(&**harness, &catalog, start))
    }
}

/// Slash commands and skills use the same alphabet.
pub(crate) fn is_command_name(name: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    name.starts_with(word) && name.chars().all(|c| word(c) || matches!(c, '.' | ':' | '-'))
}
