//! What the host needs from a machine, so that it needs nothing of it: a Node.js
//! and, on Linux, the libraries and fonts of Chromium. `scripts/browser-runtime.mjs`
//! makes it, once for many engines.

use crate::delivery::Source;
use proc::Environment;
#[cfg(target_os = "linux")]
use proc::{Spec, run};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

/// The one for this system.
pub fn published() -> Option<Source> {
    #[derive(serde::Deserialize)]
    struct Published {
        url: String,
        digest: String,
    }
    let all = include_str!("../../../../../scripts/browser-runtime.json");
    let mut all: HashMap<String, Published> = serde_json::from_str(all).ok()?;
    let cpu = if cfg!(target_arch = "x86_64") { "x64" } else { "arm64" };
    let Published { url, digest } = all.remove(&format!("{}-{cpu}", std::env::consts::OS))?;
    Some(Source { url, digest })
}

pub(crate) struct Node {
    pub program: PathBuf,
    /// Its libraries are not those of the machine.
    pub libraries: Option<PathBuf>,
}

/// The Node.js in `folder`, which has just arrived if it is `new`.
#[cfg_attr(not(target_os = "linux"), expect(clippy::unused_async, reason = "Linux has to look"))]
pub(crate) async fn node(
    folder: &Path,
    new: bool,
    environment: &Arc<Environment>,
) -> base::Result<Node> {
    let program = folder.join(if cfg!(windows) { "node.exe" } else { "node" });
    #[cfg(target_os = "linux")]
    {
        // Alpine has another C library, and an old distribution has an old one.
        let (own, mark) = (folder.join("lib"), folder.join("own-libraries"));
        if new {
            let test = Spec::new(&program, folder, environment.clone()).arg("--version");
            let works = run(&test, 4096, std::time::Duration::from_secs(20)).await;
            if !works.is_ok_and(|done| done.exit.success()) {
                let (file, loader) = (program.clone(), crate::helper::loader(&own));
                tokio::task::spawn_blocking(move || crate::helper::set_loader(&file, &loader))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .ok_or_else(|| {
                        base::Error::unavailable("The browser cannot run on this machine.")
                    })?;
                let _ = tokio::fs::write(&mark, "").await;
            }
        }
        if tokio::fs::try_exists(&mark).await.unwrap_or(false) {
            return Ok(Node { program, libraries: Some(own) });
        }
    }
    let _ = (new, environment);
    Ok(Node { program, libraries: None })
}
