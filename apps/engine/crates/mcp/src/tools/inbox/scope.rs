use crate::{
    args::{Values, wrong},
    tools::Me,
};
use base::{Error, Result, SessionId, TaskId};
use serde_json::Value;

pub(crate) fn denied() -> Error {
    Error::forbidden("This tool or target is outside the conversation's grant. Use the tools listed for this conversation.")
        .code("inbox-scope")
}

impl Me {
    /// Ordinary tools accept explicit cross-session destinations and can
    /// also quote transcripts. Check both before loading any of their data.
    pub(crate) async fn check_ordinary_targets(
        &self,
        name: &str,
        arguments: &Values,
    ) -> Result<()> {
        let number = |name| arguments.get(name).and_then(Value::as_i64);
        let task = number("taskId").and_then(TaskId::new);
        let mut targets = Vec::new();
        for field in ["sessionId", "nestedUnder"] {
            if let Some(id) = number(field).and_then(SessionId::new) {
                targets.push(id);
            }
        }
        for (field, limit) in [("sessionIds", 16), ("mentionSessionIds", 8)] {
            let Some(ids) = arguments.get(field).and_then(Value::as_array) else { continue };
            if ids.len() > limit {
                return Err(wrong(format!("Pass at most {limit} conversations in `{field}`.")));
            }
            targets.extend(ids.iter().filter_map(|value| value.as_i64().and_then(SessionId::new)));
        }
        if !self
            .engine
            .sessions
            .ordinary_mcp_allowed(self.id, task, targets, name == "finish_task")
            .await?
        {
            return Err(denied());
        }
        Ok(())
    }
}
