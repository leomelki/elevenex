//! Bringing the host to a machine that has only the engine. A server gets it when
//! an agent wants a browser for the first time, not before.

use base::{Context, Error, Kind, Result};
use proc::{Environment, Spec, run};
use sha2::{Digest, Sha256};
use std::{fs, io, path::Path, sync::Arc, time::Duration};

/// A `.tar.gz` with `main.cjs` and its packages, exactly this one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub url: String,
    /// SHA-256 in lowercase hex.
    pub digest: String,
}

const PATIENCE: Duration = Duration::from_secs(180);

fn not_delivered(why: &'static str) -> Error {
    Error::unavailable(format!(
        "The browser for agents could not be brought to this machine: {why}"
    ))
    .code("no-browser")
}

/// Fill `folder`, all of it or nothing.
pub(crate) async fn deliver(
    source: &Source,
    folder: &Path,
    environment: &Arc<Environment>,
) -> Result<()> {
    let new = folder.with_extension(format!("new-{}", std::process::id()));
    let failed = "The browser's folder cannot be used.";
    remove(&new).await;
    tokio::fs::create_dir_all(&new).await.context(Kind::Unavailable, failed)?;
    let delivered = async {
        download(source, &new, environment).await?;
        let tar =
            environment.find("tar").await.ok_or_else(|| not_delivered("there is no tar on it."))?;
        // A name without a drive: some tars take `C:` for a computer.
        let unpack = Spec::new(tar, &new, environment.clone()).args(["-xzf", PACKED]);
        if !run(&unpack, 4096, PATIENCE).await?.exit.success() {
            return Err(not_delivered("there may be no space on its disk."));
        }
        tokio::fs::remove_file(new.join(PACKED)).await.context(Kind::Unavailable, failed)?;
        // What was there is not whole, or nobody would have asked.
        remove(folder).await;
        tokio::fs::rename(&new, folder).await.context(Kind::Unavailable, failed)
    };
    let delivered = delivered.await;
    if delivered.is_err() {
        remove(&new).await;
    }
    delivered
}

const PACKED: &str = "packed.tar.gz";

async fn download(source: &Source, folder: &Path, environment: &Arc<Environment>) -> Result<()> {
    let spec = if let Some(curl) = environment.find("curl").await {
        let patience = ["--connect-timeout", "10", "--speed-limit", "1000", "--speed-time", "20"];
        Spec::new(curl, folder, environment.clone()).arg("-fsSL").args(patience).args([
            "-o",
            PACKED,
            &source.url,
        ])
    } else if let Some(wget) = environment.find("wget").await {
        let arguments = ["-q", "-T", "20", "-t", "1", "-O", PACKED, &source.url];
        Spec::new(wget, folder, environment.clone()).args(arguments)
    } else {
        return Err(not_delivered(
            "it has neither curl nor wget. Install one of them, then try again.",
        ));
    };
    let done = run(&spec, 4096, PATIENCE).await?;
    if !done.exit.success() {
        tracing::warn!(stderr = %done.stderr, "the browser host was not downloaded");
        return Err(not_delivered(
            "it could not be downloaded from GitHub. Check the internet access of this machine.",
        ));
    }
    let (packed, digest) = (folder.join(PACKED), source.digest.clone());
    // A few megabytes.
    let is_right = tokio::task::spawn_blocking(move || {
        let found = Sha256::digest(fs::read(packed)?);
        let found: String = found.iter().map(|byte| format!("{byte:02x}")).collect();
        Ok::<_, io::Error>(found == digest)
    });
    let is_right = is_right.await.context(Kind::Internal, "The download could not be checked.")?;
    match is_right.context(Kind::Unavailable, "The download could not be read.")? {
        true => Ok(()),
        false => Err(not_delivered("something else arrived than what was asked for. Try again.")),
    }
}

async fn remove(folder: &Path) {
    let _ = tokio::fs::remove_dir_all(folder).await;
}
