use crate::GitFiles;
use parking_lot::Mutex;
use rustc_hash::FxHashSet;
use std::path::Path;

/// What Git said about paths seen before.
///
/// Asking Git means starting a process, so each path is asked about once. A
/// build that writes a million files into an ignored folder costs one question.
#[derive(Default)]
pub struct Ignored(Mutex<Verdicts>);

#[derive(Default)]
struct Verdicts {
    ignored: FxHashSet<String>,
    kept: FxHashSet<String>,
    /// Ignored folders a person has opened. They and their direct children count.
    shown: FxHashSet<String>,
}

/// About 5 MB. Forgetting everything only means asking again.
const MOST: usize = 50_000;

impl Ignored {
    /// Whether changes at `path` can be dropped.
    pub fn covers(&self, path: &str) -> bool {
        let verdicts = self.0.lock();
        let shown = verdicts.shown.contains(path) || verdicts.shown.contains(parent(path));
        !shown && verdicts.is_ignored(path)
    }
    /// Whether `path` is known to be ignored, itself or because of a folder above.
    pub fn contains(&self, path: &str) -> bool {
        self.0.lock().is_ignored(path)
    }

    /// Ask Git about whatever is new in `paths`, and keep the ones that count.
    pub async fn keep(&self, git: &dyn GitFiles, root: &Path, paths: Vec<String>) -> Vec<String> {
        let unknown = self.0.lock().unknown(&paths);
        if !unknown.is_empty() {
            match git.ignored(root, &unknown).await {
                Ok(ignored) => self.0.lock().learn(unknown, ignored),
                // Reporting too much is a nuisance. Reporting too little is wrong.
                Err(error) => tracing::warn!(?error, "could not ask Git what it ignores"),
            }
        }
        paths.into_iter().filter(|path| !self.covers(path)).collect()
    }

    pub fn show(&self, folder: String) {
        self.0.lock().shown.insert(folder);
    }
    pub fn shown(&self) -> Vec<String> {
        self.0.lock().shown.iter().cloned().collect()
    }
    /// The rules changed.
    pub fn forget(&self) {
        let mut verdicts = self.0.lock();
        verdicts.ignored = FxHashSet::default();
        verdicts.kept = FxHashSet::default();
    }
}

impl Verdicts {
    fn is_ignored(&self, path: &str) -> bool {
        !self.ignored.is_empty() && self_and_above(path).any(|path| self.ignored.contains(path))
    }

    fn unknown(&self, paths: &[String]) -> Vec<String> {
        let mut unknown = FxHashSet::default();
        for path in paths.iter().filter(|path| !self.is_ignored(path)) {
            for path in self_and_above(path) {
                // What is above a known path was asked about along with it.
                if self.kept.contains(path) || !unknown.insert(path.to_owned()) {
                    break;
                }
            }
        }
        unknown.into_iter().collect()
    }

    fn learn(&mut self, asked: Vec<String>, ignored: Vec<String>) {
        if self.ignored.len() + self.kept.len() + asked.len() > MOST {
            self.ignored = FxHashSet::default();
            self.kept = FxHashSet::default();
        }
        self.ignored.extend(ignored);
        self.kept.extend(asked.into_iter().filter(|path| !self.ignored.contains(path)));
    }
}

fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(above, _)| above)
}

/// `a/b/c`, `a/b`, `a`.
fn self_and_above(path: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(path).filter(|path| !path.is_empty()), |path| {
        Some(parent(path)).filter(|path| !path.is_empty())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Answer, Pick};
    use bytes::Bytes;

    struct Rules(Mutex<Vec<Vec<String>>>);
    impl GitFiles for Rules {
        fn files<'a>(&'a self, _: &'a Path, _: Pick<'a>) -> Answer<'a, Bytes> {
            unreachable!()
        }
        fn ignored<'a>(&'a self, _: &'a Path, paths: &'a [String]) -> Answer<'a, Vec<String>> {
            let mut asked = paths.to_vec();
            asked.sort();
            self.0.lock().push(asked);
            let ignored = |path: &&String| path.starts_with("target") || path.ends_with(".log");
            let ignored = paths.iter().filter(ignored).cloned().collect();
            Box::pin(async move { Ok(ignored) })
        }
    }

    #[tokio::test]
    async fn asks_once_per_path_and_not_at_all_below_an_ignored_folder() {
        let (git, ignored) = (Rules(Mutex::default()), Ignored::default());
        let keep = async |paths: &[&str]| {
            let paths = paths.iter().map(|path| (*path).to_owned()).collect();
            ignored.keep(&git, Path::new(""), paths).await
        };
        assert_eq!(keep(&["src/a.rs", "src/x.log", "target/debug/a"]).await, ["src/a.rs"]);
        assert_eq!(keep(&["src/a.rs", "target/debug/b", "target/c"]).await, ["src/a.rs"]);
        assert_eq!(keep(&["src/b.rs"]).await, ["src/b.rs"]);
        assert_eq!(
            *git.0.lock(),
            [
                vec!["src", "src/a.rs", "src/x.log", "target", "target/debug", "target/debug/a"],
                vec!["src/b.rs"],
            ]
        );
        assert!(ignored.covers("target/anything/at/all"));
        ignored.show("target".into());
        let seen = keep(&["target", "target/new", "target/debug/new"]).await;
        assert_eq!(seen, ["target", "target/new"]);
    }
}
