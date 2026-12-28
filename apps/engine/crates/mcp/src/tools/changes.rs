//! What a task has changed.

use super::{Me, shape::yes};
use crate::{
    args::{Within, args, words, wrong},
    tool::{Effect, Tool},
};
use base::{Result, TaskId};
use review::{Comparison, FileRead, FilesRead, Line, LineKind, Place};
use serde_json::{Value, json};

pub fn tools() -> Vec<Tool> {
    vec![Tool::new(
        "review_changes",
        Effect::Reads,
        "Files that a task changed, or with `path` the changed lines of one. Compared with where its branch left its base, uncommitted files included, unless `compare` says otherwise.",
        review,
    )]
}

words!(Compare {
    Branch = "branch",
    Uncommitted = "uncommitted",
    LastCommit = "last-commit",
});

args! { Review {
    task_id: Option<TaskId> = "Yours if omitted.",
    compare: Option<Compare> = "",
    path: Option<String> = "",
    query: Option<String> = "Only files with this in their path.",
    offset: Option<Within<0, 10_000_000>> = "`next` of the last reply, to read on.",
    revision: Option<String> = "From the first reply, so that all pages show the same state.",
} }

async fn review(me: Me, args: Review) -> Result<Value> {
    let task = match args.task_id {
        Some(task) => task,
        None => me.row().await?.task,
    };
    if args.path.is_some() && args.query.is_some() {
        return Err(wrong("Pass either path or query.".into()));
    }
    let checkout = me.engine.work.checkout(task).await?;
    let place = Place {
        base: me.base(&checkout).await?,
        path: checkout.path,
        start: checkout.start_commit,
        // An agent asks right after it wrote, perhaps before that was noticed.
        state: None,
    };
    let comparison = match args.compare {
        None | Some(Compare::Branch) => Comparison::Branch,
        Some(Compare::Uncommitted) => Comparison::Uncommitted,
        Some(Compare::LastCommit) => Comparison::LastCommit,
    };
    let offset = args.offset.map_or(0, |offset| offset.0 as usize);
    let reviews = &me.engine.reviews;
    let files = |offset, revision, query| FilesRead {
        task_id: task,
        comparison,
        offset,
        revision,
        query,
        // Whoever reads this decides something by it.
        exact: true,
    };
    let Some(path) = args.path else {
        let page = reviews.files(&place, &files(offset, args.revision, args.query)).await?;
        let listed: Vec<Value> = page
            .files
            .iter()
            .map(|file| {
                json!({
                    "path": file.path,
                    "from": file.old_path,
                    "status": file.status,
                    "add": file.add,
                    "del": file.del,
                    "binary": yes(file.binary),
                    "large": yes(file.large),
                })
            })
            .collect();
        return Ok(json!({
            "base": page.base,
            "revision": page.revision,
            "total": page.total,
            "add": page.line_totals.add,
            "del": page.line_totals.del,
            "files": listed,
            "next": page.next_offset,
        }));
    };
    let revision = match args.revision {
        Some(revision) => revision,
        None => reviews.files(&place, &files(0, None, Some(path.clone()))).await?.revision,
    };
    let read = FileRead {
        task_id: task,
        comparison,
        revision,
        path,
        offset,
        // Pages are small whatever the size of the file.
        force: true,
        file_revision: None,
        context: None,
    };
    let page = reviews.file(&place, &read).await?;
    Ok(json!({
        "path": page.path,
        "revision": page.revision,
        "diff": diff(&page.lines),
        "note": page.notice.filter(|note| !note.is_empty()),
        "next": page.next_offset,
    }))
}

/// As every model has read it a million times.
fn diff(lines: &[Line]) -> String {
    let mut out = String::new();
    let mut hunk = None;
    for line in lines {
        if line.evidence.is_some() && line.evidence != hunk {
            hunk.clone_from(&line.evidence);
            out.extend(hunk.as_deref());
            out.push('\n');
        }
        out.push(match line.kind {
            LineKind::Same => ' ',
            LineKind::Added => '+',
            LineKind::Removed => '-',
        });
        out.push_str(&line.text);
        out.push('\n');
    }
    out
}

impl Me {
    /// The branch the task's work will go into.
    async fn base(&self, checkout: &work::Checkout) -> Result<Option<String>> {
        let project = self.engine.work.project(checkout.project).await?;
        let repository =
            project.repositories.items.into_iter().find(|repo| repo.id == checkout.repo);
        let chosen = repository.and_then(|repository| repository.default_base);
        if chosen.is_some() {
            return Ok(chosen);
        }
        let worktree = self.engine.git.worktree(&checkout.path).await?;
        match worktree.repository().default_base().await {
            // Then the commit it began with is what it is compared with.
            Err(error) if error.kind() == base::Kind::NotFound => Ok(None),
            found => found,
        }
    }
}
