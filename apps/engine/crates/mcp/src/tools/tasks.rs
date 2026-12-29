//! Tasks: a branch and a checkout of their own.

use super::{
    Me, REQUEST, Seconds, seconds,
    shape::{self, facts, yes},
};
use crate::{
    args::{args, words, wrong},
    tool::{Effect, Tool},
};
use base::{Error, RepoId, Result, TaskId, clip};
use serde_json::{Value, json};
use session::{ListQuery, View};
use std::time::Duration;
use work::{NewTask, Recovery, Retry, StartWith, State};

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "get_task",
            Effect::Reads,
            "One task: state, problem, branch, path of its checkout, conversations and unsent draft. Read its files by that path with your own tools.",
            get,
        ),
        Tool::new(
            "create_task",
            Effect::Acts,
            "Create a task with its own branch, checkout and first conversation, for work that must not touch your files. Give at most one of branch, existing and snapshot. Waits until the task is ready; then send its session the work.",
            create,
        ),
        Tool::new(
            "await_task",
            Effect::Reads,
            "Wait until a task is no longer being prepared or finished, and return it.",
            wait,
        ),
        Tool::new(
            "retry_task",
            Effect::Acts,
            "Prepare a failed task again, as it was or with one of the recoveries its problem offers.",
            retry,
        ),
        Tool::new(
            "update_task",
            Effect::Notes,
            "Rename a task, or replace the draft that waits unsent in its first conversation for the user.",
            update,
        ),
    ]
}

impl Me {
    pub(super) async fn show_task(&self, id: TaskId) -> Result<Value> {
        let found = self.engine.work.task_facts(id).await?;
        let mut shown = facts(&found);
        if !matches!(found.task.state, State::Finished | State::Finishing) {
            let query = ListQuery { task: id, view: View::Roots, cursor: None, limit: 10 };
            let page = self.engine.sessions.ordinary_mcp_list(query).await?;
            shown["sessions"] = page.rows.iter().map(shape::session).collect();
            shown["moreSessions"] = json!(page.next.map(|_| true));
        }
        Ok(shown)
    }

    pub(super) async fn show_settled(&self, id: TaskId, limit: Duration) -> Result<Value> {
        self.engine.work.settled(id, limit).await?;
        self.show_task(id).await
    }
}

args! { Get {
    task_id: Option<TaskId> = "Yours if omitted.",
    before_finishing: bool = "Also what finishing would stop, and work that is uncommitted or unpushed.",
} }

async fn get(me: Me, args: Get) -> Result<Value> {
    const DRAFT: usize = 4_000;
    let id = match args.task_id {
        Some(id) => id,
        None => me.row().await?.task,
    };
    let mut task = me.show_task(id).await?;
    let draft = me.engine.work.draft(id).await?;
    if !draft.is_empty() {
        let shown = clip(&draft, DRAFT);
        task["draft"] = shown.text.into();
        task["draftCut"] = json!(yes(shown.cut));
    }
    if args.before_finishing {
        let preview = me.engine.work.close_preview(id).await?;
        task["beforeFinishing"] = json!({
            "runningSessions": preview.running,
            "terminals": preview.terminals,
            "apps": preview.apps,
            "uncommittedFiles": preview.uncommitted,
            "unpushedCommits": preview.unpushed,
        });
    }
    Ok(task)
}

args! { Create {
    request_id: String = REQUEST,
    name: String = "A short title.",
    repo_id: Option<RepoId> = "Yours if omitted.",
    branch: Option<String> = "Name of the new branch. Made from the title if omitted.",
    base: Option<String> = "Branch or commit the new branch starts from. The repository's default if omitted.",
    existing: Option<String> = "Work on this local or remote branch instead of a new one.",
    snapshot: Option<String> = "Work on the last commit of this branch or revision, without a branch. For reviews.",
    temporary: bool = "You will finish it yourself when you have its result. The user does not expect to keep it.",
    draft: Option<String> = "Text to leave unsent in its first conversation, for the user to check and send.",
    wait_seconds: Option<Seconds> = "120 if omitted.",
} }

/// `None` if nothing was said about it.
fn start(
    branch: Option<String>,
    base: Option<String>,
    existing: Option<String>,
    snapshot: Option<String>,
) -> Result<Option<StartWith>> {
    Ok(match (branch, base, existing, snapshot) {
        (None, None, None, None) => None,
        (name, base, None, None) => Some(StartWith::NewBranch { name, base }),
        (None, None, Some(branch), None) => Some(StartWith::Branch(branch)),
        (None, None, None, Some(of)) => Some(StartWith::Snapshot(of)),
        _ => {
            return Err(wrong(
                "Give branch and base for a new branch, or existing alone, or snapshot alone."
                    .into(),
            ));
        }
    })
}

async fn create(me: Me, args: Create) -> Result<Value> {
    let start = start(args.branch, args.base, args.existing, args.snapshot)?;
    let repo = match args.repo_id {
        Some(repo) => repo,
        None => me.engine.work.task(me.row().await?.task).await?.repo_id,
    };
    let new = NewTask {
        repo,
        name: args.name,
        start: start.unwrap_or(StartWith::NewBranch { name: None, base: None }),
        request_id: me.request(&args.request_id)?,
        creator: Some(me.id),
        temporary: args.temporary,
        draft: args.draft.unwrap_or_default(),
    };
    let task = me.engine.work.create_task(new).await?;
    me.show_settled(task.id, seconds(args.wait_seconds, 120)).await
}

args! { Wait {
    task_id: TaskId = "",
    wait_seconds: Option<Seconds> = "300 if omitted.",
} }

async fn wait(me: Me, args: Wait) -> Result<Value> {
    me.show_settled(args.task_id, seconds(args.wait_seconds, 300)).await
}

words!(Way {
    UseExisting = "use-existing",
    Snapshot = "snapshot",
    ExceedLimit = "exceed-worktree-limit",
    RestoreBranch = "restore-branch",
    NewWorkspace = "new-workspace",
    UseSavedRef = "use-saved-ref",
});

args! { Again {
    task_id: TaskId = "",
    recovery: Option<Way> = "One that its problem offers. use-existing works in the user's own checkout and exceed-worktree-limit takes more disk, so both need userRequested.",
    saved_commit: Option<String> = "With use-saved-ref: the commit that was offered.",
    branch: Option<String> = "Start from something else, as in create_task.",
    base: Option<String> = "",
    existing: Option<String> = "",
    snapshot: Option<String> = "",
    user_requested: bool = "The user asked for this recovery.",
    wait_seconds: Option<Seconds> = "120 if omitted.",
} }

async fn retry(me: Me, args: Again) -> Result<Value> {
    let start = start(args.branch, args.base, args.existing, args.snapshot)?;
    let recovery = match args.recovery {
        None => None,
        Some(way @ (Way::UseExisting | Way::ExceedLimit)) => {
            me.needs_person(args.user_requested, "This recovery").await?;
            Some(if way == Way::UseExisting {
                Recovery::UseExisting
            } else {
                Recovery::ExceedWorktreeLimit
            })
        }
        Some(Way::Snapshot) => Some(Recovery::Snapshot),
        Some(Way::RestoreBranch) => Some(Recovery::RestoreBranch),
        Some(Way::NewWorkspace) => Some(Recovery::NewWorkspace),
        Some(Way::UseSavedRef) => Some(Recovery::UseSavedRef { commit: args.saved_commit }),
    };
    me.engine.work.retry_task(args.task_id, Retry { recovery, start }).await?;
    me.show_settled(args.task_id, seconds(args.wait_seconds, 120)).await
}

args! { Update {
    task_id: Option<TaskId> = "Yours if omitted.",
    name: Option<String> = "",
    draft: Option<String> = "Empty removes it.",
} }

async fn update(me: Me, args: Update) -> Result<Value> {
    if args.name.is_none() && args.draft.is_none() {
        return Err(wrong("Give a name or a draft.".into()));
    }
    let id = match args.task_id {
        Some(id) => id,
        None => me.row().await?.task,
    };
    let work = &me.engine.work;
    // First what can be refused for more reasons.
    if let Some(draft) = &args.draft {
        work.save_draft(id, draft).await?;
    }
    if let Some(name) = &args.name {
        work.rename_task(id, name).await.map_err(|error| match &args.draft {
            None => error,
            Some(_) => Error::new(
                error.kind(),
                format!("The draft was saved, the name was not. {}", error.message()),
            ),
        })?;
    }
    Ok(json!({ "taskId": id, "saved": true }))
}
