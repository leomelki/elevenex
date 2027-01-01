//! Finishing tasks, which ends everything in them, and taking that back.

use super::{Me, Seconds, seconds, shape::facts};
use crate::{
    args::args,
    tool::{Effect, Tool},
};
use base::{Result, TaskId};
use serde_json::{Value, json};
use work::{Consent, State};

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "finish_task",
            Effect::Ends,
            "End a task: archives its conversations, stops what runs in it and gives its checkout back. Branch, commits and history stay; uncommitted files stay where they are. It does not commit, merge or push. A temporary task that you created can be finished once nothing runs in it. Any other needs the user's request, and completing the work is not one. Your own task closes after your final reply.",
            finish,
        ),
        Tool::new(
            "reopen_task",
            Effect::Acts,
            "Withdraw your own finish request or resume a finished task with its branch and conversations. Your temporary tasks can be released again. Use the returned path, which may have changed.",
            reopen,
        ),
    ]
}

args! { Finish {
    task_id: TaskId = "",
    user_requested: bool = "The user explicitly asked to finish this task.",
    stop_running: bool = "The user agreed to stop what still runs in it.",
    wait_seconds: Option<Seconds> = "60 if omitted.",
} }

async fn finish(me: Me, args: Finish) -> Result<Value> {
    let work = &me.engine.work;
    let id = args.task_id;
    if me.row().await?.task == id {
        me.needs_person(args.user_requested, "Finishing your own task").await?;
        work.finish_after(id, me.id, args.stop_running).await?;
        return Ok(json!({
            "taskId": id,
            "scheduled": true,
            "next": "Send your final reply and end your turn. The task closes then. reopen_task withdraws this.",
        }));
    }
    let found = work.task_facts(id).await?;
    let mine = found.task.temporary && found.created_by == Some(me.id);
    if mine && !args.user_requested {
        work.finish_temporary(id, me.id).await?;
    } else {
        me.needs_person(args.user_requested, "Finishing this task").await?;
        work.finish_task(id, Consent { stop: args.stop_running, apps: None }).await?;
    }
    work.settled(id, seconds(args.wait_seconds, 60)).await?;
    Ok(facts(&work.task_facts(id).await?))
}

args! { Reopen {
    task_id: TaskId = "",
    wait_seconds: Option<Seconds> = "120 if omitted.",
} }

async fn reopen(me: Me, args: Reopen) -> Result<Value> {
    let work = &me.engine.work;
    let (id, limit) = (args.task_id, seconds(args.wait_seconds, 120));
    if me.row().await?.task == id {
        let withdrawn = work.cancel_finish(id, me.id).await?;
        return Ok(json!({ "taskId": id, "withdrawn": withdrawn }));
    }
    // One that is still closing can only be opened again after that.
    let task = work.settled(id, limit).await?;
    if task.state == State::Finished {
        if work.task_facts(id).await?.released_by == Some(me.id) {
            work.reopen_temporary(id, me.id).await?;
        } else {
            work.reopen_task(id).await?;
        }
    }
    me.show_settled(id, limit).await
}
