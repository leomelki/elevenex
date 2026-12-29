//! Which files a checkout has, as far as Git knows.

use crate::{Worktree, path::canonical, repository::blocking};
use base::Result;
use bytes::Bytes;
use rustc_hash::FxHashMap;

/// Which files to name.
#[derive(Clone, Copy, Debug)]
pub enum Which<'a> {
    /// What the index has. Quick at any size.
    Tracked,
    /// Files Git neither tracks nor ignores. Looks into every folder.
    New,
    /// Both, below these folders only.
    Within(&'a [String]),
}

/// Windows allows 32 767 characters for a whole command line.
const ARGUMENTS: usize = 24 * 1024;

impl Worktree {
    /// Names of files relative to the root, each followed by a NUL, in no
    /// particular order. Entries a sparse checkout keeps off the disk are left
    /// out. A tracked file that was deleted is still named, and one in conflict
    /// more than once.
    pub async fn file_names(&self, which: Which<'_>) -> Result<Bytes> {
        if matches!(which, Which::New) && self.has_many_files().await? {
            // A scan finds them without going through all folders again.
            let status = self.local_status().await?;
            if status.total == status.changes.len() {
                let new = status.changes.iter().filter(|change| change.is_new());
                let names = new.flat_map(|change| [change.path.bytes(), b"\0"]);
                return Ok(names.flatten().copied().collect::<Vec<u8>>().into());
            }
        }
        let list = |options: &[&str]| self.read([&["ls-files", "-z", "-t"], options].concat());
        let calls = match which {
            Which::Tracked => vec![list(&["--cached"])],
            Which::New => vec![list(&["--others", "--exclude-standard"])],
            Which::Within(folders) => {
                let both = ["--cached", "--others", "--exclude-standard", "--"];
                let calls = chunks(folders).map(|folders| list(&both).args(folders));
                calls.map(|call| call.global("--literal-pathspecs")).collect()
            }
        };
        let _reading = self.own.in_use.read().await;
        let mut names = Vec::new();
        for call in calls {
            let call = call.config("core.fsmonitor=false");
            call.records("The files could not be listed.", |record| {
                // `<tag> <name>`, where `S` means it is not checked out.
                if let Some(name) = record.get(2..).filter(|_| record[0] != b'S') {
                    names.extend_from_slice(name);
                    names.push(0);
                }
                Ok(())
            })
            .await?;
        }
        Ok(names.into())
    }

    /// Which of `paths` Git ignores. They need not exist. A tracked file is
    /// never ignored, and neither is a folder with a tracked file in it.
    pub async fn ignored(&self, paths: &[String]) -> Result<Vec<String>> {
        let (root, asked) = (self.root.clone(), paths.to_vec());
        let paths = blocking(move || {
            // Git refuses the whole question if one path leads through a link.
            let mut direct: FxHashMap<String, bool> = FxHashMap::default();
            Ok(asked
                .into_iter()
                .filter(|path| {
                    let parent = path.trim_end_matches('/').rsplit_once('/').map_or("", |(p, _)| p);
                    *direct.entry(parent.to_owned()).or_insert_with(|| {
                        let folder = root.join(parent);
                        canonical(&folder).map_or(true, |real| parent.is_empty() || real == folder)
                    })
                })
                .collect::<Vec<_>>())
        })
        .await?;
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let _reading = self.own.in_use.read().await;
        // `./` keeps a leading `:` from being read as a pattern.
        let input: String = paths.iter().map(|path| format!("./{path}\0")).collect();
        let lead = "Ignored files could not be recognised.";
        // Without `--no-index` Git compares every path with the whole index.
        let call = self.read(["check-ignore", "-z", "--stdin", "--no-index"]).input(input);
        let (ended, found) = call.output(64 * 1024 * 1024).await?;
        if ended.exit.code != Some(1) {
            ended.check(lead)?;
        }
        let mut ignored: Vec<String> = found
            .split(|byte| *byte == 0)
            .filter_map(|path| std::str::from_utf8(path).ok()?.strip_prefix("./"))
            .map(str::to_owned)
            .collect();
        let mut tracked: Vec<String> = Vec::new();
        for chunk in chunks(&ignored) {
            let call = self.read(["ls-files", "-z", "--"]).args(chunk);
            call.global("--literal-pathspecs")
                .records(lead, |name| {
                    tracked.push(String::from_utf8_lossy(name).into_owned());
                    Ok(())
                })
                .await?;
        }
        tracked.sort_unstable();
        ignored.retain(|path| {
            let path = path.trim_end_matches('/');
            let first = tracked.partition_point(|name| name.as_str() < path);
            let inside = |name: &String| {
                name.strip_prefix(path).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
            };
            // Names such as `path-x` sort between `path` and `path/x`.
            !tracked[first..].iter().take_while(|name| name.starts_with(path)).any(inside)
        });
        Ok(ignored)
    }
}

/// Split arguments so that each part fits on a command line.
fn chunks(arguments: &[String]) -> impl Iterator<Item = &[String]> {
    let mut rest = arguments;
    std::iter::from_fn(move || {
        let mut size = 0;
        let fits = rest.iter().take_while(|argument| {
            size += argument.len() + 3;
            size <= ARGUMENTS
        });
        let (chunk, after) = rest.split_at(fits.count().max(1).min(rest.len()));
        rest = after;
        (!chunk.is_empty()).then_some(chunk)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_arguments_without_losing_any() {
        let long = vec!["x".repeat(10_000); 7];
        let sizes: Vec<_> = chunks(&long).map(<[String]>::len).collect();
        assert_eq!(sizes, [2, 2, 2, 1]);
        assert_eq!(chunks(&["y".repeat(ARGUMENTS * 2)]).count(), 1);
        assert_eq!(chunks(&[]).count(), 0);
    }
}
