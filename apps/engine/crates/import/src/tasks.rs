//! Projects, repositories, checkouts and tasks.
//!
//! Rows keep their ids. The refs that protect the first and the last commit of
//! a task are named after its id, and so is what windows remember about it.

use crate::{
    earlier::{Earlier, Task},
    places::{Ground, Place, Places, is_commit},
};
use base::{clip_utf16, uuid};
use base64::{Engine, prelude::BASE64_STANDARD};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};
use store::{OptionalExtension, Outcome, Transaction, params};
use work::{Appearance, Image};

/// One line that is not empty and not longer than people can type today.
pub fn line(text: &str, most: usize, otherwise: &str) -> String {
    let one = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let one = clip_utf16(&one, most).text.trim_end();
    if one.is_empty() { otherwise.to_owned() } else { one.to_owned() }
}

/// Returns how many there are. Those the earlier engine made for itself stay behind.
pub fn projects(db: &Transaction<'_>, earlier: &Earlier) -> Outcome<usize> {
    let mut names = FxHashSet::default();
    let shown = earlier.projects.iter().filter(|project| !project.hidden);
    let mut count = 0;
    for project in shown {
        // Names that differ only by case were two names.
        let wanted = line(&project.name, 90, "Project");
        let mut name = wanted.clone();
        for number in 2.. {
            if names.insert(name.to_ascii_lowercase()) {
                break;
            }
            name = format!("{wanted} ({number})");
        }
        let (look, image) = looks(&project.looks);
        db.execute(
            "INSERT INTO project (id, name, instructions, appearance, image, archived_at,
                                  created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                project.id,
                name,
                project.instructions,
                look,
                image,
                project.archived,
                project.created,
                project.updated,
            ],
        )?;
        count += 1;
    }
    Ok(count)
}

/// How it looks in the rail. What this version does not know is left out.
fn looks(looks: &Value) -> (Option<String>, Option<Vec<u8>>) {
    let mut look = Appearance::default();
    let read = |key: &str| looks["appearance"][key].clone();
    look.look = serde_json::from_value(read("look")).ok();
    look.hue = serde_json::from_value(read("hue")).ok();
    look.emoji = read("emoji").as_str().map(|emoji| clip_utf16(emoji, 64).text.to_owned());
    look.icon = read("icon").as_str().map(|icon| clip_utf16(icon, 64).text.to_owned());
    let image = looks["projectImage"].as_str().and_then(|url| Image::from_data_url(url).ok());
    let image = image.and_then(|image| {
        let url = image.data_url();
        BASE64_STANDARD.decode(url.split_once(',')?.1).ok()
    });
    (serde_json::to_string(&look).ok(), image)
}

/// Returns the row each of the earlier ones became. Two of one project can turn
/// out to be the same folder.
pub fn repositories(
    db: &Transaction<'_>,
    earlier: &Earlier,
    places: &Places,
) -> Outcome<FxHashMap<i64, i64>> {
    let mut became = FxHashMap::default();
    for repo in &earlier.repos {
        let known = "SELECT 1 FROM project WHERE id = ?1";
        let Some(ground) = places.grounds.get(&repo.id) else { continue };
        if !db.prepare_cached(known)?.exists([repo.project])? {
            continue;
        }
        let same: Option<i64> = db
            .prepare_cached("SELECT id FROM repo WHERE project_id = ?1 AND common_dir = ?2")?
            .query_row(params![repo.project, ground.common_dir], |row| row.get(0))
            .optional()?;
        if let Some(same) = same {
            became.insert(repo.id, same);
            continue;
        }
        db.execute(
            "INSERT INTO repo (id, project_id, name, path, common_dir, base_ref, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                repo.id,
                repo.project,
                line(&repo.name, 100, "repository"),
                ground.path,
                ground.common_dir,
                ground.base,
                repo.created,
            ],
        )?;
        became.insert(repo.id, repo.id);
    }
    Ok(became)
}

/// The checkouts the engine may give to tasks: those the earlier one created.
/// Those of tasks are entered even if their folder is gone, because Git may
/// still have to be told.
pub fn checkouts(
    db: &Transaction<'_>,
    earlier: &Earlier,
    places: &Places,
    became: &FxHashMap<i64, i64>,
) -> Outcome<FxHashSet<i64>> {
    let mut entered = FxHashSet::default();
    for checkout in earlier.checkouts.iter().filter(|checkout| checkout.ours) {
        let owner = earlier.tasks.iter().find(|task| {
            task.linked && task.checkout == Some(checkout.id) && became.contains_key(&task.repo)
        });
        let place = owner.and_then(|task| places.tasks.get(&task.id));
        let (common_dir, path, rest) = match (owner, place) {
            // Whatever it is now, it is not a checkout.
            (Some(task), Some(Place::Changed)) if task.finished.is_some() => continue,
            (Some(task), Some(place)) => {
                let Some(ground) = places.grounds.get(&task.repo) else { continue };
                let path = match place {
                    Place::Here { root, .. } => root,
                    _ => &checkout.path,
                };
                (ground.common_dir.clone(), path.clone(), None)
            }
            _ => match free(earlier, places, &checkout.path) {
                Some(found) => found,
                None => continue,
            },
        };
        let added = db.execute(
            "INSERT OR IGNORE INTO worktree (id, common_dir, path, rest_commit, created_at, used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![checkout.id, common_dir, path, rest, checkout.created, checkout.updated],
        )?;
        if added == 1 {
            entered.insert(checkout.id);
        }
    }
    Ok(entered)
}

/// A checkout no task has. It is only offered to the next task if it is still
/// on the commit its last one ended with: anything else is somebody's work.
fn free(
    earlier: &Earlier,
    places: &Places,
    path: &str,
) -> Option<(String, String, Option<String>)> {
    let real = git::canonical(path.as_ref()).ok()?;
    let (ground, entry) = places.grounds.values().find_map(|ground| {
        let listed = ground.checkouts.iter().flatten();
        let entry = listed.into_iter().find(|entry| entry.root == real && !entry.is_main)?;
        Some((ground, entry))
    })?;
    let on = entry.head.commit.filter(|_| entry.head.branch.is_none());
    let on = on.map(|commit| commit.to_string()).filter(|commit| {
        let ended = |task: &&Task| task.path == path && task.end.as_ref() == Some(commit);
        earlier.tasks.iter().any(|task| ended(&task))
    });
    Some((ground.common_dir.clone(), entry.root.to_str()?.to_owned(), on))
}

/// The ids of those that are here now.
#[derive(Default)]
pub struct Tasks {
    pub open: FxHashSet<i64>,
    pub closed: FxHashSet<i64>,
}

/// `talked_in` are the repositories' own folders that had conversations.
pub fn tasks(
    db: &Transaction<'_>,
    earlier: &Earlier,
    places: &Places,
    became: &FxHashMap<i64, i64>,
    entered: &FxHashSet<i64>,
    talked_in: &FxHashMap<i64, i64>,
) -> Outcome<Tasks> {
    let mut done = Tasks::default();
    // Those that have a branch checked out come before those that want one.
    let is_here = |task: &Task| matches!(places.tasks.get(&task.id), Some(Place::Here { .. }));
    let mut order: Vec<&Task> = earlier.tasks.iter().filter(|task| !task.is_other).collect();
    order.sort_by_key(|task| match task.finished {
        None => (0, i64::from(!is_here(task)), task.id),
        Some(at) => (1, at, task.id),
    });
    let mut taken = Taken::default();
    for task in order {
        let (Some(&repo), Some(ground)) = (became.get(&task.repo), places.grounds.get(&task.repo))
        else {
            continue;
        };
        let row = if task.is_main {
            // It was never a task, but the place where conversations without one
            // were. They are kept as those of a closed task.
            let Some(&at) = talked_in.get(&task.id) else { continue };
            Row::main(task, ground, at)
        } else {
            let place = places.tasks.get(&task.id).unwrap_or(&Place::None);
            let start = places.starts.get(&task.id);
            Row::of(task, place, start, entered)
        };
        let row = taken.settle(row, &ground.common_dir);
        insert(db, task, repo, &row)?;
        let done = if row.finished.is_some() { &mut done.closed } else { &mut done.open };
        done.insert(task.id);
    }
    Ok(done)
}

/// What the engine would say about a task it looks at now.
struct Row {
    name: String,
    state: &'static str,
    step: Option<&'static str>,
    issue: Option<Value>,
    branch: Option<String>,
    path: Option<String>,
    checkout: Option<i64>,
    external: bool,
    setup: Value,
    finished: Option<i64>,
}

impl Row {
    fn main(task: &Task, ground: &Ground, at: i64) -> Self {
        let main = ground.checkouts.iter().flatten().find(|entry| entry.is_main);
        let branch =
            main.and_then(|entry| entry.head.branch.clone()).or_else(|| task.branch.clone());
        Self {
            name: "Conversations outside of tasks".to_owned(),
            state: "finished",
            step: None,
            issue: None,
            setup: start(task, branch.as_deref(), None),
            branch,
            path: Some(ground.path.clone()),
            checkout: None,
            external: false,
            finished: Some(at),
        }
    }

    fn of(task: &Task, place: &Place, chosen: Option<&Value>, entered: &FxHashSet<i64>) -> Self {
        let is_preparing = task.finished.is_none() && task.state == "preparing";
        // It was given a folder that nothing was put into yet.
        let place =
            if is_preparing && !matches!(place, Place::Here { .. }) { &Place::None } else { place };
        let chosen = chosen.filter(|_| *place == Place::None);
        let checkout = task.checkout.filter(|id| task.linked && entered.contains(id));
        let branch = match place {
            Place::Here { branch, .. } => branch.clone(),
            Place::Missing { branch: Some(branch) } => Some(branch.clone()),
            _ => task.branch.clone().filter(|_| !task.snapshot),
        };
        let mut row = Self {
            name: line(&task.name, 160, "Task"),
            state: "ready",
            step: None,
            issue: None,
            setup: start(task, branch.as_deref(), chosen),
            branch,
            path: Some(match place {
                Place::Here { root, .. } => root.clone(),
                _ => task.path.clone(),
            })
            .filter(|path| !path.is_empty()),
            checkout: checkout.filter(|_| *place != Place::None),
            external: checkout.is_none() && *place != Place::None,
            finished: task.finished,
        };
        let failed = |row: &mut Self, issue: Value| {
            row.state = "failed";
            row.issue = Some(issue);
        };
        if task.finished.is_some() {
            row.state = "finished";
            row.external = false;
            // Closing left it where it was, because of what is in it.
            let kept = matches!(place, Place::Here { .. } | Place::Unknown);
            row.checkout = checkout.filter(|_| kept);
            row.issue = row.checkout.map(|_| {
                let reason = said(task).unwrap_or("It had changes that are not committed.");
                json!({ "kind": "kept", "reason": reason })
            });
            return row;
        }
        match place {
            Place::Here { .. } | Place::Unknown => match task.state.as_str() {
                // Was interrupted, and goes on.
                _ if is_preparing => (row.state, row.step) = ("preparing", Some("queued")),
                "finishing" => row.state = "finishing",
                _ => {
                    // The folder is there, so conversations can go on in it.
                    row.issue = said(task)
                        .filter(|_| task.state == "failed")
                        .map(|reason| json!({ "kind": "not-finished", "reason": reason }));
                }
            },
            Place::Missing { .. } => failed(&mut row, json!({ "kind": "folder-missing" })),
            Place::Changed => {
                failed(&mut row, json!({ "kind": "folder-changed", "path": task.path }));
            }
            Place::None if is_preparing => {
                (row.state, row.step) = ("preparing", Some("queued"));
            }
            // It gave its folder back, or never had one. Another is prepared
            // when a person asks for it.
            Place::None if task.start.is_some() || said(task).is_none() => {
                failed(&mut row, json!({ "kind": "folder-missing" }));
            }
            Place::None => {
                let reason = said(task).unwrap_or_default();
                let message = format!("It could not be set up: {reason} Try again.");
                failed(&mut row, json!({ "kind": "other", "message": message }));
            }
        }
        row
    }
}

/// What the earlier engine told the person about it.
fn said(task: &Task) -> Option<&str> {
    let words = task.error["message"].as_str().or_else(|| task.error.as_str())?.trim();
    (!words.is_empty()).then(|| clip_utf16(words, 400).text)
}

/// Where to go back to: the branch or the commit it was on, or else what was
/// chosen when it was created.
fn start(task: &Task, branch: Option<&str>, chosen: Option<&Value>) -> Value {
    let commit = [&task.end, &task.start].into_iter().flatten().find(|commit| is_commit(commit));
    let start = match (chosen, branch, commit) {
        (Some(chosen), ..) => chosen.clone(),
        (None, Some(branch), _) => json!({ "branch": format!("refs/heads/{branch}") }),
        (None, None, Some(commit)) => json!({ "snapshot": commit }),
        // Nothing is known. Preparing it says that this does not exist.
        (None, None, None) => json!({ "branch": format!("refs/heads/{}", task.name) }),
    };
    json!({ "start": start })
}

/// New rows do not get the id of something that stayed behind or was deleted:
/// refs, folders and what windows remember may still carry it.
pub fn go_on_counting(db: &Transaction<'_>, earlier: &Earlier) -> Outcome<()> {
    for (table, last) in &earlier.last_ids {
        db.execute(
            "INSERT INTO sqlite_sequence (name, seq) SELECT ?1, 0
             WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?1)",
            [table],
        )?;
        db.execute(
            "UPDATE sqlite_sequence SET seq = max(seq, ?2) WHERE name = ?1",
            params![table, last],
        )?;
    }
    Ok(())
}

/// What only one task can have. The earlier database did not always insist.
#[derive(Default)]
struct Taken {
    branches: FxHashSet<(String, String)>,
    checkouts: FxHashSet<i64>,
    folders: FxHashSet<String>,
    last_finished: i64,
}

impl Taken {
    fn settle(&mut self, mut row: Row, common_dir: &str) -> Row {
        row.checkout = row.checkout.filter(|id| self.checkouts.insert(*id));
        if row.external && !row.path.as_ref().is_some_and(|path| self.folders.insert(path.clone()))
        {
            row.external = false;
        }
        match &mut row.finished {
            // Pages of closed tasks end at a time, so no two may share one.
            Some(at) => {
                *at = (*at).max(self.last_finished + 1);
                self.last_finished = *at;
            }
            None => {
                let owns = row.checkout.is_some() || row.external;
                if !owns && matches!(row.state, "ready" | "finishing") {
                    row.state = "failed";
                    row.issue = Some(json!({ "kind": "folder-missing" }));
                    row.path = None;
                }
                row.branch = row
                    .branch
                    .filter(|branch| self.branches.insert((common_dir.to_owned(), branch.clone())));
            }
        }
        row
    }
}

fn insert(db: &Transaction<'_>, task: &Task, repo: i64, row: &Row) -> Outcome<()> {
    let commit = |id: &Option<String>| id.clone().filter(|id| is_commit(id));
    let is_open = row.finished.is_none();
    let stage = task.stage.as_deref().filter(|stage| ["planned", "waiting"].contains(stage));
    let finish = task.finish["sessionId"].as_i64().filter(|_| is_open && row.state == "ready");
    let finish = finish.map(|session| {
        let id = task.finish["requestId"].as_str().map_or_else(uuid, str::to_owned);
        json!({ "id": id, "session": session, "stop": task.finish["confirmStop"] == true })
    });
    db.prepare_cached(
        "INSERT INTO task (id, repo_id, name, branch, stage, state, step, setup, issue, path,
                           worktree_id, external, start_commit, final_commit, draft, position,
                           request_id, temporary, created_by, finish_request, created_at,
                           updated_at, finished_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18,
                 ?19, ?20, ?21, ?22, ?23)",
    )?
    .execute(params![
        task.id,
        repo,
        row.name,
        row.branch.as_deref().unwrap_or_default(),
        stage.unwrap_or("active"),
        row.state,
        row.step,
        row.setup.to_string(),
        row.issue.as_ref().map(Value::to_string),
        row.path,
        row.checkout,
        row.external,
        commit(&task.start),
        commit(&task.end),
        task.draft,
        // The newest was at the top.
        -(task.id as f64),
        task.request,
        task.temporary && is_open && task.creator.is_some(),
        task.creator,
        finish.map(|finish| finish.to_string()),
        task.created,
        task.updated,
        row.finished,
    ])?;
    Ok(())
}
