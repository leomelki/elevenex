//! Where agents worked before, as their own saved history says. Only the folder
//! and the time are read, never what was said.

use super::place::{millis, start};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use std::{
    fs::DirEntry,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::Duration,
};
use store::rusqlite::{Connection, OpenFlags};

/// An agent's history on this machine. Most machines have one or two of them.
#[derive(Clone, Debug)]
pub enum History {
    /// A folder for each directory it worked in, with files of JSON lines. Also
    /// how Pi does it.
    Folders(PathBuf),
    /// Codex: `<year>/<month>/<day>/rollout-<time>-<id>.jsonl`.
    Days(PathBuf),
    /// OpenCode's database.
    Database(PathBuf),
    /// Antigravity: a file with a list of folders, without times.
    List(PathBuf),
}

/// A folder in which an agent worked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Seen {
    pub path: PathBuf,
    pub at: Option<i64>,
    /// The agent noticed a Git repository there.
    pub in_git: bool,
}

/// Of each history, the latest.
const MOST: usize = 400;
const PIECE: u64 = 64 * 1024;
const THREADS: usize = 4;

/// Whether nobody waits for it any more.
type Over<'a> = &'a (dyn Fn() -> bool + Sync);

pub(super) fn read(histories: &[History], over: Over<'_>) -> Vec<Seen> {
    let mut found: FxHashMap<PathBuf, Seen> = FxHashMap::default();
    for history in histories {
        let seen = match history {
            History::Folders(path) => folders(path, over),
            History::Days(path) => days(path, over),
            History::Database(path) => database(path).unwrap_or_default(),
            History::List(path) => list(path),
        };
        for seen in seen {
            let known = found.entry(seen.path.clone()).or_insert_with(|| seen.clone());
            known.at = known.at.max(seen.at);
            known.in_git |= seen.in_git;
        }
    }
    let mut found: Vec<_> = found.into_values().filter(|seen| seen.path.is_absolute()).collect();
    found.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.path.cmp(&b.path)));
    found
}

fn entries(folder: &Path) -> impl Iterator<Item = DirEntry> {
    std::fs::read_dir(folder).into_iter().flatten().flatten()
}
fn changed(entry: &DirEntry) -> Option<i64> {
    millis(entry.metadata().ok()?.modified().ok()?)
}
fn is_lines(entry: &DirEntry) -> bool {
    entry.path().extension().is_some_and(|extension| extension == "jsonl")
}

/// Opening hundreds of files that nobody has read lately is mostly waiting, so
/// several are opened at the same time.
fn together<T: Sync>(
    all: &[T],
    over: Over<'_>,
    read: impl Fn(&T) -> Option<Seen> + Sync,
) -> Vec<Seen> {
    let share = all.len().div_ceil(THREADS).max(1);
    let read = &read;
    std::thread::scope(|scope| {
        let parts = all.chunks(share).map(|part| {
            let part = part.iter().take_while(|_| !over());
            scope.spawn(move || part.filter_map(read).collect::<Vec<_>>())
        });
        let parts: Vec<_> = parts.collect();
        parts.into_iter().filter_map(|part| part.join().ok()).flatten().collect()
    })
}

fn folders(root: &Path, over: Over<'_>) -> Vec<Seen> {
    let mut folders: Vec<_> =
        entries(root).map(|entry| (changed(&entry), entry.path())).take(10 * MOST).collect();
    folders.sort_unstable_by(|a, b| b.cmp(a));
    folders.truncate(MOST);
    together(&folders, over, |(_, folder)| {
        let files = entries(folder).filter(is_lines);
        let latest = files.filter_map(|entry| Some((changed(&entry)?, entry.path()))).max();
        let (at, file) = latest?;
        seen(&file, Some(at))
    })
}

fn days(root: &Path, over: Over<'_>) -> Vec<Seen> {
    // Names are times, so the last ones are the latest.
    let latest = |folder: &Path| {
        let mut inside: Vec<_> = entries(folder).map(|entry| entry.path()).collect();
        inside.sort_unstable_by(|a, b| b.cmp(a));
        inside.into_iter()
    };
    let files = latest(root)
        .flat_map(|year| latest(&year))
        .flat_map(|month| latest(&month))
        .flat_map(|day| latest(&day))
        .filter(|file| file.extension().is_some_and(|extension| extension == "jsonl"));
    let files: Vec<_> = files.take(MOST).collect();
    together(&files, over, |file| {
        let at = std::fs::metadata(file).ok()?.modified().ok().and_then(millis);
        seen(file, at)
    })
}

/// The folder is named near the beginning, and with Claude Code in every line,
/// of which the first can be longer than what is read.
fn seen(file: &Path, at: Option<i64>) -> Option<Seen> {
    let of = |text: &str| {
        let path = PathBuf::from(value(text, "\"cwd\":")?);
        let branch = value(text, "\"gitBranch\":").is_some_and(|branch| !branch.is_empty());
        Some(Seen { path, at, in_git: branch || text.contains("\"git\":{") })
    };
    start(file, PIECE).as_deref().and_then(of).or_else(|| of(&end(file)?))
}

fn end(file: &Path) -> Option<String> {
    let mut file = std::fs::File::open(file).ok()?;
    let size = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(size.saturating_sub(PIECE))).ok()?;
    let mut text = Vec::new();
    file.take(PIECE).read_to_end(&mut text).ok()?;
    Some(String::from_utf8_lossy(&text).into_owned())
}

/// The text after a key. What a person or an agent said cannot pass for one,
/// because quotes inside a text are escaped.
fn value(text: &str, key: &str) -> Option<String> {
    let rest = &text[text.find(key)? + key.len()..];
    serde_json::Deserializer::from_str(rest).into_iter::<String>().next()?.ok()
}

fn database(file: &Path) -> Option<Vec<Seen>> {
    // Opening a file that is not there would create nothing, but takes longer.
    if !file.is_file() {
        return None;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = Connection::open_with_flags(file, flags).ok()?;
    db.busy_timeout(Duration::from_millis(200)).ok()?;
    let sql = "SELECT directory, max(time_updated) FROM session GROUP BY directory
               ORDER BY 2 DESC LIMIT ?1";
    let mut select = db.prepare(sql).ok()?;
    let rows = select.query_map([i64::try_from(MOST).ok()?], |row| {
        let path = PathBuf::from(row.get::<_, String>(0)?);
        Ok(Seen { path, at: row.get(1)?, in_git: false })
    });
    Some(rows.ok()?.flatten().collect())
}

fn list(file: &Path) -> Vec<Seen> {
    #[derive(Deserialize)]
    struct Listed {
        projects: FxHashMap<PathBuf, serde::de::IgnoredAny>,
    }
    let text = start(file, 1 << 20).unwrap_or_default();
    let listed = serde_json::from_str::<Listed>(&text).map(|listed| listed.projects);
    let paths = listed.unwrap_or_default().into_keys().take(MOST);
    paths.map(|path| Seen { path, at: None, in_git: false }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reads_the_folder_and_the_time_of_every_history() {
        let dir = testkit::folder().unwrap();
        let root = dir.path();
        let (one, two, three) = (root.join("one"), root.join("two \"x\""), root.join("three"));
        let text = |path: &Path| serde_json::to_string(path).unwrap();
        let put = |name: &str, body: String| {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        };
        let said = format!("{{\"text\":{}}}\n", serde_json::json!("\"cwd\":\"/wrong\""));
        put("claude/a/1.jsonl", format!("{said}{{\"cwd\":{},\"gitBranch\":\"x\"}}\n", text(&one)));
        // The folder comes after more than is read at first.
        let long = "y".repeat(PIECE as usize + 100);
        put("claude/b/1.jsonl", format!("{{\"m\":\"{long}\",\"cwd\":{}}}\n", text(&two)));
        put("claude/c/notes.txt", "{\"cwd\":\"/no\"}".into());
        put(
            "codex/2026/12/31/rollout-1.jsonl",
            format!("{{\"payload\":{{\"cwd\":{},\"git\":{{}}}}}}\n", text(&three)),
        );
        put("codex/2026/12/30/rollout-0.jsonl.zst", "packed".into());
        put("list.json", format!("{{\"projects\":{{{}:\"one\"}}}}", text(&one)));
        let db = Connection::open(root.join("open.db")).unwrap();
        db.execute_batch("CREATE TABLE session (directory TEXT, time_updated INTEGER)").unwrap();
        let far = i64::MAX / 2;
        db.execute("INSERT INTO session VALUES (?1, ?2)", (three.to_str().unwrap(), far)).unwrap();
        let histories = [
            History::Folders(root.join("claude")),
            History::Days(root.join("codex")),
            History::List(root.join("list.json")),
            History::Database(root.join("open.db")),
            History::Database(root.join("missing.db")),
            History::Days(root.join("missing")),
        ];
        let found = read(&histories, &|| false);
        assert_eq!(found.len(), 3, "{found:?}");
        assert_eq!((&found[0].path, found[0].at, found[0].in_git), (&three, Some(far), true));
        let find = |path: &PathBuf| found.iter().find(|seen| seen.path == *path).unwrap();
        assert!(find(&one).in_git && find(&one).at.is_some());
        assert!(!find(&two).in_git);
        assert!(!root.join("missing.db").exists());
        assert!(read(&histories, &|| true).iter().all(|seen| seen.path != two));
    }
}
