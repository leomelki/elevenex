use crate::{
    Root, Staging,
    fault::{Explain, blocking},
    root::plain,
    stage::create_private,
};
use base::{Result, SessionId};
use bytes::Bytes;
use futures_util::Stream;
use serde::Serialize;
use std::{path::PathBuf, sync::Arc, time::SystemTime};
use tokio::sync::watch;

/// Files a person adds to a prompt.
///
/// They live in the data directory for as long as the conversation, because the
/// agent's history keeps referring to them by path.
#[derive(Clone)]
pub struct Attachments {
    folder: PathBuf,
    staging: Staging,
    /// Counts the files that came in.
    arrived: Arc<watch::Sender<u64>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    /// Absolute, for the prompt.
    pub path: PathBuf,
    pub name: String,
    pub size: u64,
}

impl Attachments {
    pub const LIMIT: u64 = 20 * 1024 * 1024;

    /// `staging` must be on the same disk, as everything in the data directory is.
    pub fn new(folder: impl Into<PathBuf>, staging: Staging) -> Self {
        Self { folder: folder.into(), staging, arrived: Arc::new(watch::Sender::new(0)) }
    }

    /// Receive a file for a conversation the caller has checked access to.
    pub async fn add<S, E>(
        &self,
        session: SessionId,
        name: &str,
        source: S,
        size: Option<u64>,
    ) -> Result<Attachment>
    where
        S: Stream<Item = Result<Bytes, E>>,
        E: Into<Box<dyn std::error::Error + Send + Sync>>,
    {
        let staged = self.staging.receive(source, size, Self::LIMIT).await?;
        let name = safe_name(name);
        // A folder of its own keeps two files with one name apart.
        let folder = self.folder.join(session.to_string()).join(base::uuid());
        let added = blocking(move || {
            create_private(&folder)?;
            let path = folder.join(&name);
            let size = staged.size;
            staged.settle(&path)?;
            let path = plain(&std::fs::canonicalize(path).explain()?);
            Ok(Attachment { path, name, size })
        });
        let added = added.await?;
        self.arrived.send_modify(|count| *count += 1);
        Ok(added)
    }

    /// Changes whenever a file has come in, for any conversation.
    pub fn arrivals(&self) -> watch::Receiver<u64> {
        self.arrived.subscribe()
    }

    /// Where files with these names and sizes are, each name as the person has
    /// it. Whole files only, and the same one never twice. The first to come in
    /// is the first to be taken, so that asking again answers the same.
    pub async fn find(
        &self,
        session: SessionId,
        wanted: Vec<(String, u64)>,
    ) -> Result<Vec<Option<PathBuf>>> {
        let folder = self.folder.join(session.to_string());
        blocking(move || {
            let mut there = Vec::new();
            // Nothing came in yet if the folder does not exist.
            for one in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                for file in std::fs::read_dir(one.path()).into_iter().flatten().flatten() {
                    let Ok(found) = file.metadata() else { continue };
                    if found.is_file() {
                        let at = found.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                        there.push((at, file.path(), file.file_name(), found.len()));
                    }
                }
            }
            there.sort_unstable();
            let mut take = |(name, size): (String, u64)| {
                let name = safe_name(&name);
                let at = there.iter().position(|(_, _, own, len)| *own == *name && *len == size)?;
                let (_, path, ..) = there.remove(at);
                Some(plain(&std::fs::canonicalize(path).ok()?))
            };
            Ok(wanted.into_iter().map(&mut take).collect())
        })
        .await
    }

    /// Access to a conversation's attachments, and to no other's.
    pub async fn root(&self, session: SessionId) -> Result<Option<Root>> {
        match Root::open(self.folder.join(session.to_string())).await {
            Err(error) if error.has_code("missing") => Ok(None),
            root => root.map(Some),
        }
    }

    /// Delete the attachments of conversations that no longer exist. Call it after
    /// deleting conversations, and once at start-up.
    pub async fn collect(&self, store: &store::Store) -> Result<()> {
        crate::prune::prune(store, &self.folder, "session").await.map(drop)
    }
}

/// Agents receive the path inside a Markdown link and in shell commands, so only
/// characters that need no quoting anywhere are kept.
fn safe_name(name: &str) -> String {
    let plain: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || ".-_".contains(c) { c } else { '_' })
        .collect();
    // The end, because it holds the extension.
    let kept = &plain[plain.len().saturating_sub(120)..];
    let kept = kept.trim_start_matches('.').trim_end_matches('.');
    let reserved = crate::TreePath::parse(kept).is_err();
    if kept.is_empty() || reserved { format!("file_{kept}") } else { kept.to_owned() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::stream;
    use std::convert::Infallible;

    #[tokio::test]
    async fn finds_what_came_in_by_name_and_size() {
        let dir = testkit::folder().unwrap();
        let all =
            Attachments::new(dir.path().join("files"), Staging::new(dir.path().join("staging")));
        let session = SessionId::from_row(7);
        let add = async |name: &str, text: &'static str| {
            let source = stream::iter([Ok::<_, Infallible>(Bytes::from(text))]);
            all.add(session, name, source, Some(text.len() as u64)).await.unwrap().path
        };
        let wanted = || {
            [("mon été.txt", 3), ("a.txt", 2), ("a.txt", 2)]
                .map(|(name, size)| (name.to_owned(), size))
        };
        assert_eq!(all.find(session, wanted().into()).await.unwrap(), [None, None, None]);
        let mut arrivals = all.arrivals();
        let summer = add("mon été.txt", "one").await;
        assert!(arrivals.has_changed().unwrap());
        arrivals.mark_unchanged();
        add("a.txt", "longer").await;
        let first = add("a.txt", "no").await;
        let found = all.find(session, wanted().into()).await.unwrap();
        assert_eq!(found, [Some(summer.clone()), Some(first.clone()), None]);
        let second = add("a.txt", "ok").await;
        let found = all.find(session, wanted().into()).await.unwrap();
        assert_eq!(found[0], Some(summer));
        assert!(found[1..].contains(&Some(first)) && found[1..].contains(&Some(second)));
        let other = all.find(SessionId::from_row(8), wanted().into()).await.unwrap();
        assert_eq!(other, [None, None, None]);
    }

    #[test]
    fn names_are_safe_to_pass_on() {
        for (name, safe) in [
            ("photo.png", "photo.png"),
            ("../../etc/passwd", "_.._etc_passwd"),
            ("mon été (1).jpg", "mon__t___1_.jpg"),
            (".git", "git"),
            ("...", "file_"),
            ("", "file_"),
        ] {
            assert_eq!(safe_name(name), safe, "{name}");
        }
        let long = safe_name(&("x".repeat(300) + ".webm"));
        assert!(long.len() == 120 && long.ends_with(".webm"));
        if cfg!(windows) {
            assert_eq!(safe_name("nul.txt"), "file_nul.txt");
        }
    }
}
