//! Conversations. What was said stays in the files of each agent, where it is
//! found by the id and the folder that are taken over here.

use crate::{
    choices::Defaults,
    earlier::{Earlier, HARNESSES, Talk, TalkKind},
    tasks::line,
};
use harness::Selection;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use store::{Outcome, Transaction, params};

/// Which conversations have a place, and why the others do not.
#[derive(Default)]
pub struct Sorted<'a> {
    pub kept: Vec<&'a Talk>,
    pub of_assistant: usize,
    pub asides: usize,
    pub without_task: usize,
    pub temporary: usize,
    pub unknown_agent: usize,
}

pub fn sort<'a>(earlier: &'a Earlier) -> Sorted<'a> {
    let tasks: FxHashSet<i64> =
        earlier.tasks.iter().filter(|task| !task.is_other).map(|task| task.id).collect();
    let mut sorted = Sorted::default();
    for talk in &earlier.talks {
        if talk.kind == TalkKind::Assistant {
            sorted.of_assistant += 1;
        } else if talk.kind == TalkKind::Aside {
            sorted.asides += 1;
        } else if talk.temporary {
            sorted.temporary += 1;
        } else if !talk.task.is_some_and(|task| tasks.contains(&task)) {
            sorted.without_task += 1;
        } else if !HARNESSES.contains(&harness(talk)) {
            sorted.unknown_agent += 1;
        } else {
            sorted.kept.push(talk);
        }
    }
    sorted
}

/// The agent a conversation is with. Rows of the first versions say Claude,
/// whatever was used.
fn harness(talk: &Talk) -> &str {
    let mut begun = HARNESSES.iter().zip(&talk.natives).filter(|(_, id)| id.is_some());
    let named = talk.harness.as_deref().unwrap_or("claude");
    let is_stale = named == "claude" && talk.natives[4].is_none();
    match begun.next() {
        Some((first, _)) if is_stale => first,
        _ => named,
    }
}

/// Folders Claude Code was once told to use, and the conversations in them.
pub struct ClaudeFolders(FxHashMap<String, PathBuf>);

impl ClaudeFolders {
    /// Blocking. `usual` is where conversations are looked for anyway.
    pub fn read(folders: &[String], usual: Option<&Path>) -> Self {
        let mut found = FxHashMap::default();
        if folders.is_empty() {
            return Self(found);
        }
        let ids = |folder: &Path| {
            let projects =
                std::fs::read_dir(folder.join("projects")).into_iter().flatten().flatten();
            let files = projects.flat_map(|project| {
                std::fs::read_dir(project.path()).into_iter().flatten().flatten()
            });
            let ids = files.filter_map(|file| {
                Some(file.file_name().to_str()?.strip_suffix(".jsonl")?.to_owned())
            });
            ids.collect::<FxHashSet<_>>()
        };
        // The one used last comes first.
        for folder in folders.iter().map(PathBuf::from) {
            for id in ids(&folder) {
                found.entry(id).or_insert_with(|| folder.clone());
            }
        }
        for id in usual.map(ids).unwrap_or_default() {
            found.remove(&id);
        }
        Self(found)
    }
}

/// How the adapters of the engine find a conversation again.
struct Native {
    id: Option<String>,
    state: Option<Value>,
}

impl Native {
    /// May read the beginning of a file.
    fn of(talk: &Talk, harness: &str, claude: &ClaudeFolders) -> Self {
        let at = HARNESSES.iter().position(|name| *name == harness);
        let id = at.and_then(|at| talk.natives[at].clone());
        match (harness, id) {
            // It was to begin anew with the next message.
            ("antigravity", _) if talk.antigravity["resetPending"] == true => {
                Self { id: None, state: None }
            }
            ("claude", Some(id)) => {
                let state = claude.0.get(&id).map(|folder| json!({ "config": folder }));
                Self { id: Some(id), state }
            }
            // The earlier engine kept the file, Pi's own id is inside.
            ("pi", Some(file)) => {
                Self { id: Some(pi_id(Path::new(&file))), state: Some(json!({ "file": file })) }
            }
            (_, id) => Self { id, state: None },
        }
    }
}

fn pi_id(file: &Path) -> String {
    use std::io::{BufRead, BufReader, Read};
    let first = std::fs::File::open(file).ok().and_then(|file| {
        let mut line = String::new();
        BufReader::new(file.take(64 * 1024)).read_line(&mut line).ok()?;
        serde_json::from_str::<Value>(&line).ok()?["id"].as_str().map(str::to_owned)
    });
    first.unwrap_or_else(|| {
        // `<time>_<id>.jsonl`
        let name = file.file_stem().unwrap_or_default().to_string_lossy();
        name.rsplit_once('_').map_or(&*name, |(_, id)| id).to_owned()
    })
}

/// Explicit choices of the conversation, on top of what others start with.
fn selection(talk: &Talk, harness: &str, defaults: &Defaults) -> Selection {
    let mut selection = defaults.of(harness);
    let explicit = match harness {
        "antigravity" if talk.antigravity.is_object() => &talk.antigravity,
        _ if talk.agent["provider"] == harness => &talk.agent,
        _ => &Value::Null,
    };
    let model = match (explicit.get("model"), harness) {
        (Some(model), _) => Some(model),
        (None, "claude") => talk.claude.get("model"),
        _ => None,
    };
    if let Some(model) = model.map(|model| model.as_str().map(str::to_owned))
        && model != selection.model
    {
        // The rest was chosen for another model, which may offer more.
        selection = Selection { model, ..Selection::default() };
    }
    if let Some(effort) = explicit.get("reasoningEffort") {
        selection.effort = effort.as_str().map(str::to_owned);
    }
    if let Some(fast) = explicit["fastMode"].as_bool() {
        selection.fast = fast;
    }
    selection
}

pub fn insert(
    db: &Transaction<'_>,
    talks: &[&Talk],
    tasks: &FxHashSet<i64>,
    closed: &FxHashSet<i64>,
    defaults: &Defaults,
    claude: &ClaudeFolders,
) -> Outcome<usize> {
    let mut open = FxHashMap::default();
    let mut all = FxHashSet::default();
    let mut add = db.prepare_cached(
        "INSERT INTO session (id, task_id, name, nest_order, harness, native_id, native_state, cwd,
                              selection, permission_mode, plan, started_at, completed_at,
                              completed_kind, seen_at, archived_at, archived_by, created_at,
                              updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18,
                 ?19)",
    )?;
    for talk in talks {
        let Some(task) = talk.task.filter(|task| tasks.contains(task)) else { continue };
        let harness = harness(talk);
        let native = Native::of(talk, harness, claude);
        let has_begun = native.id.is_some() || talk.completed.is_some();
        // Closing a task archived all of its conversations. Now it does not.
        let archived = talk.archived && !(talk.with_task && closed.contains(&task));
        let mode = talk.antigravity["mode"].as_str().filter(|mode| {
            harness == "antigravity" && ["default", "accept-edits", "auto"].contains(mode)
        });
        let plan = match harness {
            "antigravity" => talk.antigravity["plan"] == true,
            // Knows no such thing, and refuses to start with it.
            "pi" => false,
            _ => talk.plan,
        };
        add.execute(params![
            talk.id,
            task,
            talk.name.as_deref().map(|name| line(name, 160, "Conversation")),
            talk.order,
            harness,
            native.id,
            native.state.map(|state| state.to_string()),
            talk.cwd,
            serde_json::to_string(&selection(talk, harness, defaults))?,
            mode,
            plan,
            has_begun.then_some(talk.created),
            talk.completed,
            talk.completed.map(|_| "done"),
            talk.completed.filter(|_| !talk.unseen),
            archived.then_some(talk.updated),
            archived.then_some("person"),
            talk.created,
            talk.updated,
        ])?;
        all.insert(talk.id);
        if !archived {
            open.insert(talk.id, (task, talk.parent));
        }
    }
    // Once all of them are there. An archived one keeps its parent, and gets
    // back to it when it is restored.
    let mut link =
        db.prepare_cached("UPDATE session SET parent_id = ?2, delegated_by = ?3 WHERE id = ?1")?;
    let talks = talks.iter().filter(|talk| all.contains(&talk.id));
    for talk in talks.clone() {
        let parent = match open.get(&talk.id) {
            Some((task, parent)) => root(&open, *task, *parent),
            None => talk.parent.filter(|parent| all.contains(parent) && *parent != talk.id),
        };
        let delegated_by = talk.delegated_by.filter(|caller| all.contains(caller));
        if parent.is_some() || delegated_by.is_some() {
            link.execute(params![talk.id, parent, delegated_by])?;
        }
    }
    Ok(all.len())
}

/// Conversations nest one level deep, under open ones of the same task.
fn root(
    open: &FxHashMap<i64, (i64, Option<i64>)>,
    task: i64,
    mut parent: Option<i64>,
) -> Option<i64> {
    let mut root = None;
    for _ in 0..32 {
        let Some(next) = parent else { return root };
        match open.get(&next) {
            Some((of, above)) if *of == task => (root, parent) = (Some(next), *above),
            _ => return root,
        }
    }
    // They go round in a circle.
    None
}
