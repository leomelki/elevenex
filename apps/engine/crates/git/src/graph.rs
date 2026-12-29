//! A commit graph of our own for a shallow repository with a long history.
//!
//! Git keeps parents and dates of commits in a graph file, and with it counts 20 000 commits in
//! 0.3 s instead of 4 s. In a shallow repository it neither writes nor reads one, because the graph
//! would lead past the boundary. Large companies hand out exactly such clones: shallow, but with a
//! million commits.
//!
//! So Git writes a graph for us as if there were no boundary. We then take the parents away from the
//! commits at the boundary, which is what being shallow means, and let walks read that instead of
//! `.git/shallow`. The person's own files are not touched. It belongs to one version of the
//! boundary; another one needs another graph.

use crate::{
    Oid, Repository,
    call::Call,
    refs::{Stamp, missing, read_small},
    repository::blocking,
    snapshot::{ALTERNATES, path_list},
};
use base::{Error, Millis, Result, digest_hex, hex_token};
use parking_lot::Mutex;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

#[derive(Default)]
pub(crate) struct Graph {
    /// For which boundary there is a graph, and where, if there is one.
    found: Mutex<Option<(Stamp, Option<PathBuf>)>>,
    working: AtomicBool,
    /// Git could not write one for this boundary, usually because older commits are not here.
    refused: Mutex<Option<Stamp>>,
    /// When it last got new commits.
    extended: Mutex<Option<Instant>>,
}

/// A walk that takes longer than this is worth a better graph.
const SLOW: Duration = Duration::from_millis(400);
/// For a million commits it takes about a minute.
const LONGEST: Duration = Duration::from_secs(20 * 60);
/// Some hundred commits that are not in the graph cost nothing.
const EXTENDED_EVERY: Duration = Duration::from_secs(30 * 60);
/// Each addition is a layer. With more than this, the graph is written anew.
const MOST_LAYERS: usize = 48;
const READY: &str = "ready";

impl Repository {
    /// Walk through history with `args`. `tips` are the commits it begins from.
    pub(crate) async fn walk(
        &self,
        args: &[String],
        tips: &[Oid],
        lead: &str,
    ) -> Result<(Option<i32>, Vec<u8>)> {
        const MOST: usize = 1024;
        let began = Instant::now();
        let graph = self.graph().await?;
        if let Some(graph) = &graph {
            let call = self.with_graph(self.read(args.iter().cloned()), graph);
            let (ended, found) = call.output(MOST).await?;
            // 1 is an answer too: there is no common history.
            if ended.stopped.is_some() || matches!(ended.exit.code, Some(0 | 1)) {
                ended.check(lead).or_else(|error| match ended.exit.code {
                    Some(1) => Ok(()),
                    _ => Err(error),
                })?;
                self.improve_after(began, tips);
                return Ok((ended.exit.code, found));
            }
            tracing::debug!(stderr = ended.stderr, "a commit graph could not be used");
        }
        let (ended, found) = self.read(args.iter().cloned()).output(MOST).await?;
        if ended.exit.code != Some(1) {
            ended.check(lead)?;
        }
        self.improve_after(began, tips);
        Ok((ended.exit.code, found))
    }

    fn with_graph(&self, call: Call, graph: &Path) -> Call {
        let objects = self.repo.common.join("objects");
        let others = call.toolchain().variable(ALTERNATES);
        // Git reads the graph of the first store that has one.
        call.config("core.commitGraph=true")
            .env("GIT_OBJECT_DIRECTORY", graph)
            .env(ALTERNATES, path_list(&objects, others))
            // Set but empty means that the repository is not shallow.
            .env("GIT_SHALLOW_FILE", "")
            // Commits beyond the boundary may be missing. They are not needed.
            .env("GIT_NO_LAZY_FETCH", "1")
    }

    /// The graph for the current boundary. `None` where there is none yet, or Git's own is used.
    async fn graph(&self) -> Result<Option<PathBuf>> {
        let repository = self.clone();
        let look = move || {
            let repo = &repository.repo;
            let shallow = repo.common.join("shallow");
            let Some(stamp) = Stamp::read(&shallow) else { return Ok(Look::Known(None)) };
            // Git ignores graphs where history is rewritten, and ours would lead past the boundary.
            if ["refs/replace", "info/grafts"].iter().any(|name| repo.common.join(name).exists()) {
                return Ok(Look::Known(None));
            }
            if let Some((of, graph)) = repo.graph.found.lock().as_ref()
                && *of == stamp
                // Another engine may have replaced it.
                && graph.as_ref().is_none_or(|graph| graph.join(READY).is_file())
            {
                return Ok(Look::Known(graph.clone()));
            }
            let Some(boundary) = read_small(&shallow)? else { return Ok(Look::Known(None)) };
            let key = key_of(&boundary);
            let ready = |graph: &PathBuf| {
                let name = graph.file_name().unwrap_or_default().to_string_lossy();
                name.starts_with(&key) && graph.join(READY).is_file()
            };
            let graphs = graphs_in(&graphs_of(&repo.common))?;
            Ok(Look::New(stamp, commits_in(&boundary), graphs.into_iter().filter(ready).max()))
        };
        match blocking(look).await? {
            Look::Known(graph) => Ok(graph),
            Look::New(stamp, cut, graph) => {
                let graph = match graph {
                    Some(graph) if self.is_honoured(&graph, &cut).await? => Some(graph),
                    _ => None,
                };
                *self.repo.graph.found.lock() = Some((stamp, graph.clone()));
                Ok(graph)
            }
        }
    }

    /// Whether Git reads this graph, and so stops at the boundary. It may not for reasons that are
    /// not checked here, such as replaced commits in `packed-refs`.
    async fn is_honoured(&self, graph: &Path, cut: &[Oid]) -> Result<bool> {
        let tips: String = cut.iter().map(|id| format!("{id}\n")).collect();
        let call = self.with_graph(self.read(["rev-list", "--count", "--stdin"]), graph);
        let (ended, count) = call.input(tips).output(64).await?;
        let count = String::from_utf8_lossy(&count).trim().parse();
        Ok(ended.exit.code == Some(0) && count == Ok(cut.len()))
    }

    fn improve_after(&self, began: Instant, tips: &[Oid]) {
        if began.elapsed() < SLOW {
            return;
        }
        let (repository, tips) = (self.background(), tips.to_vec());
        self.repo.host.life.spawn(async move {
            if let Err(error) = repository.improve_graph(&tips).await {
                tracing::debug!(?error, "history stays slower to walk");
            }
        });
    }

    /// Make sure that the graph of a shallow repository has these commits. Does nothing in others.
    pub(crate) async fn improve_graph(&self, tips: &[Oid]) -> Result<()> {
        let state = &self.repo.graph;
        if state.working.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let _working = Working(&state.working);
        let shallow = self.repo.common.join("shallow");
        let read = move || Ok(Stamp::read(&shallow).zip(read_small(&shallow)?));
        let Some((stamp, boundary)) = blocking(read).await? else { return Ok(()) };
        if *state.refused.lock() == Some(stamp) || !self.repo.toolchain.since(29) {
            return Ok(());
        }
        let ids = |ids: &[Oid]| ids.iter().map(|id| format!("{id}\n")).collect::<String>();
        let graphs = graphs_of(&self.repo.common);
        if let Some(graph) = self.graph().await? {
            if state.extended.lock().is_some_and(|at| at.elapsed() < EXTENDED_EVERY) {
                return Ok(());
            }
            *state.extended.lock() = Some(Instant::now());
            let chain = tokio::fs::read(graph.join(LAYERS).join("commit-graph-chain")).await?;
            if chain.split(|byte| *byte == b'\n').count() <= MOST_LAYERS {
                // Joining layers would read the commits again, and bring the parents back.
                return self.write_graph(&graph, "--split=no-merge", ids(tips)).await;
            }
        }

        let cut = commits_in(&boundary);
        let refs = ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes"];
        let refs = self.read(refs).text("The branches could not be read.").await?;
        let all = format!("{}{}{refs}\n", ids(tips), ids(&cut));
        let made_at = Millis::now().0;
        let graph = graphs.join(format!("{}-{made_at}-{}", key_of(&boundary), hex_token(4)));
        let in_use = state.found.lock().as_ref().and_then(|(_, graph)| graph.clone());
        let made = async {
            discard_all_but(in_use, graphs).await?;
            tokio::fs::create_dir_all(graph.join("info")).await?;
            self.write_graph(&graph, "--split=replace", all).await?;
            let (path, commits) = (graph.clone(), cut.clone());
            blocking(move || cut_parents(&path, &commits)).await?;
            if !self.is_honoured(&graph, &cut).await? {
                return Err(Error::internal("Git does not use the commit graph."));
            }
            Ok(tokio::fs::write(graph.join(READY), []).await?)
        };
        let made: Result<()> = made.await;
        if made.is_err() {
            let _ = tokio::fs::remove_dir_all(&graph).await;
            *state.refused.lock() = Some(stamp);
        } else {
            *state.found.lock() = None;
        }
        made
    }

    async fn write_graph(&self, graph: &Path, split: &str, tips: String) -> Result<()> {
        let args = ["commit-graph", "write", split, "--stdin-commits", "--no-progress"];
        self.with_graph(self.read(args), graph)
            .input(tips)
            .deadline(LONGEST)
            .bytes("The commit graph could not be written.")
            .await
            .map(drop)
    }
}

enum Look {
    Known(Option<PathBuf>),
    New(Stamp, Vec<Oid>, Option<PathBuf>),
}

const LAYERS: &str = "info/commit-graphs";

struct Working<'a>(&'a AtomicBool);
impl Drop for Working<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn commits_in(boundary: &[u8]) -> Vec<Oid> {
    boundary.split(|byte| *byte == b'\n').filter_map(Oid::from_hex).collect()
}

fn key_of(boundary: &[u8]) -> String {
    let mut key = digest_hex([boundary]);
    key.truncate(16);
    key
}

fn graphs_of(common: &Path) -> PathBuf {
    common.join("elevenex").join("graphs")
}

fn graphs_in(folder: &Path) -> Result<Vec<PathBuf>> {
    match std::fs::read_dir(folder) {
        Ok(entries) => Ok(entries.flatten().map(|entry| entry.path()).collect()),
        Err(error) if missing(&error) => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

/// Discard what earlier boundaries left, and unfinished work. The graph in use goes when the next
/// one is made, so nobody loses it in the middle of a walk. Young ones may be another engine's.
async fn discard_all_but(in_use: Option<PathBuf>, graphs: PathBuf) -> Result<()> {
    blocking(move || {
        for graph in graphs_in(&graphs)? {
            let changed = std::fs::metadata(&graph).and_then(|found| found.modified()).ok();
            let age = changed.and_then(|at| at.elapsed().ok()).unwrap_or_default();
            if Some(&graph) != in_use.as_ref() && age > LONGEST {
                let _ = std::fs::remove_dir_all(&graph);
            }
        }
        Ok(())
    })
    .await
}

/// Take the parents from these commits, in the only file of a new graph. Blocking.
///
/// The format is described in `gitformat-commit-graph(5)`. The checksum at the end is not renewed:
/// only `git commit-graph verify` looks at it, and it would complain about the parents as well.
fn cut_parents(graph: &Path, commits: &[Oid]) -> Result<()> {
    let odd = || Error::internal("Git wrote a commit graph in an unexpected way.");
    const NO_PARENT: [u8; 4] = 0x7000_0000_u32.to_be_bytes();
    let layers = graph.join(LAYERS);
    let mut files = Vec::new();
    for entry in std::fs::read_dir(layers)? {
        let path = entry?.path();
        if path.extension().is_some_and(|kind| kind == "graph") {
            files.push(path);
        }
    }
    let [path] = &files[..] else { return Err(odd()) };
    let mut access = std::fs::metadata(path)?.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        access.set_mode(0o600);
    }
    #[cfg(not(unix))]
    access.set_readonly(false);
    std::fs::set_permissions(path, access)?;
    let mut file = File::options().read(true).write(true).open(path)?;
    let mut header = [0; 8];
    file.read_exact(&mut header)?;
    let [b'C', b'G', b'P', b'H', 1, hash, chunks, 0] = header else { return Err(odd()) };
    let length = if hash == 2 { 32 } else { 20 };
    let (mut names, mut data) = (None, None);
    for _ in 0..chunks {
        let mut chunk = [0; 12];
        file.read_exact(&mut chunk)?;
        let (id, at) = chunk.split_at(4);
        let at = u64::from_be_bytes(at.try_into().map_err(|_| odd())?);
        match id {
            b"OIDL" => names = Some(at),
            b"CDAT" => data = Some(at),
            _ => {}
        }
    }
    // The first is followed by the second, or by something that is not longer than needed here.
    let (names, data) = names.zip(data).ok_or_else(odd)?;
    let fan_out_end = names.checked_sub(4).ok_or_else(odd)?;
    file.seek(SeekFrom::Start(fan_out_end))?;
    let mut count = [0; 4];
    file.read_exact(&mut count)?;
    let count = u64::from(u32::from_be_bytes(count));
    for commit in commits {
        let (mut low, mut high) = (0, count);
        while low < high {
            let middle = low + (high - low) / 2;
            let mut name = vec![0; length];
            file.seek(SeekFrom::Start(names + middle * length as u64))?;
            file.read_exact(&mut name)?;
            if name.as_slice() < commit.bytes() { low = middle + 1 } else { high = middle }
        }
        let mut name = vec![0; length];
        file.seek(SeekFrom::Start(names + low * length as u64))?;
        file.read_exact(&mut name)?;
        if low == count || name != commit.bytes() {
            return Err(odd());
        }
        // `<tree> <first parent> <second parent> <generation and date>`
        let row = data + low * (length as u64 + 16);
        file.seek(SeekFrom::Start(row + length as u64))?;
        file.write_all(&[NO_PARENT, NO_PARENT].concat())?;
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::Git;
    use base::Life;
    use proc::{Environment, Environments};
    use std::process::Command;

    fn git(root: &Path, args: &[&str]) -> String {
        let named = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
        let quiet = ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
        let mut command = Command::new("git");
        let done = command.args(named).args(quiet).args(args).current_dir(root).output().unwrap();
        assert!(done.status.success(), "{args:?}: {}", String::from_utf8_lossy(&done.stderr));
        String::from_utf8(done.stdout).unwrap().trim().to_owned()
    }

    fn commits(root: &Path, count: usize) -> Oid {
        for n in 0..count {
            git(root, &["commit", "-q", "--allow-empty", "-m", &n.to_string()]);
        }
        Oid::from_hex(git(root, &["rev-parse", "HEAD"]).as_bytes()).unwrap()
    }

    async fn same_as_git(root: &Path, repository: &Repository) {
        for args in [
            &["rev-list", "--left-right", "--count", "main...side"][..],
            &["rev-list", "--count", "main"],
            &["rev-list", "--count", "side"],
            &["merge-base", "main", "side"],
        ] {
            let owned: Vec<String> = args.iter().map(|&part| part.to_owned()).collect();
            let (_, ours) = repository.walk(&owned, &[], "walk").await.unwrap();
            assert_eq!(String::from_utf8(ours).unwrap().trim(), git(root, args), "{args:?}");
        }
    }

    #[tokio::test]
    async fn walks_with_a_graph_stop_at_the_boundary() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        git(root, &["init", "-q", "-b", "main"]);
        // Two lines of history that lead past the boundary, and join before it.
        commits(root, 3);
        git(root, &["checkout", "-q", "-b", "side"]);
        let one = commits(root, 3);
        commits(root, 2);
        git(root, &["checkout", "-q", "main"]);
        let two = commits(root, 4);
        commits(root, 2);
        git(root, &["merge", "-q", "--no-edit", "side"]);
        commits(root, 2);
        git(root, &["checkout", "-q", "side"]);
        commits(root, 2);
        let whole = git(root, &["rev-list", "--count", "main"]);
        std::fs::write(root.join(".git/shallow"), format!("{one}\n{two}\n")).unwrap();
        assert_ne!(git(root, &["rev-list", "--count", "main"]), whole);
        // Even if the person does not want graphs, because then ours would lead past it.
        git(root, &["config", "core.commitGraph", "false"]);

        let life = Life::new();
        let environment = Environment::from_vars(std::env::vars_os());
        let engine = Git::new(Environments::fixed(environment), life.clone());
        let worktree = engine.worktree(&crate::canonical(root).unwrap()).await.unwrap();
        let repository = worktree.repository();
        same_as_git(root, repository).await;
        assert_eq!(repository.graph().await.unwrap(), None);

        if !repository.repo.toolchain.since(29) {
            return;
        }
        repository.improve_graph(&[]).await.unwrap();
        let graph = repository.graph().await.unwrap().expect("a graph was made");
        same_as_git(root, repository).await;

        // New commits come in layers.
        for _ in 0..3 {
            let tip = commits(root, 9);
            *repository.repo.graph.extended.lock() = None;
            repository.improve_graph(&[tip]).await.unwrap();
            same_as_git(root, repository).await;
        }
        let layers = std::fs::read_to_string(graph.join(LAYERS).join("commit-graph-chain"));
        assert_eq!(layers.unwrap().lines().count(), 4);
        assert_eq!(repository.graph().await.unwrap(), Some(graph));

        // Another boundary, another graph.
        std::fs::write(root.join(".git/shallow"), format!("{one}\n{two}\n{one}\n")).unwrap();
        assert_eq!(repository.graph().await.unwrap(), None);
        same_as_git(root, repository).await;

        // Git ignores graphs where commits are replaced.
        std::fs::write(root.join(".git/shallow"), format!("{one}\n{two}\n")).unwrap();
        assert!(repository.graph().await.unwrap().is_some());
        git(root, &["replace", "--graft", "main~1", "main~2^2"]);
        same_as_git(root, repository).await;
        git(root, &["pack-refs", "--all", "--prune"]);
        *repository.repo.graph.found.lock() = None;
        same_as_git(root, repository).await;
        drop(engine);
        life.token().cancel();
    }
}
