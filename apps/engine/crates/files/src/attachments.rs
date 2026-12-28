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
use std::path::PathBuf;

/// Files a person adds to a prompt.
///
/// They live in the data directory for as long as the conversation, because the
/// agent's history keeps referring to them by path.
#[derive(Clone)]
pub struct Attachments {
    folder: PathBuf,
    staging: Staging,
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
        Self { folder: folder.into(), staging }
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
        blocking(move || {
            create_private(&folder)?;
            let path = folder.join(&name);
            let size = staged.size;
            staged.settle(&path)?;
            let path = plain(&std::fs::canonicalize(path).explain()?);
            Ok(Attachment { path, name, size })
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
            assert_eq!(super::safe_name(name), safe, "{name}");
        }
        let long = super::safe_name(&("x".repeat(300) + ".webm"));
        assert!(long.len() == 120 && long.ends_with(".webm"));
        if cfg!(windows) {
            assert_eq!(super::safe_name("nul.txt"), "file_nul.txt");
        }
    }
}
