//! Bringing the host, and a Node.js for it, to a machine that has only the engine.
//! A server gets them when an agent wants a browser for the first time, not before.

use crate::runtime::Runtime;
use base::{Context, Error, Kind, Result};
use proc::{Environment, Spec, run};
use sha2::{Digest, Sha256};
use std::{
    fmt::Display,
    fs,
    io::{self, Read},
    path::Path,
    sync::Arc,
    time::Duration,
};

/// One file, exactly this one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub url: String,
    /// SHA-256 in lowercase hex.
    pub digest: String,
}

/// It ends much sooner when nothing arrives any more.
const PATIENCE: Duration = Duration::from_secs(600);

fn not_delivered(why: impl Display) -> Error {
    Error::unavailable(format!(
        "The browser for agents could not be brought to this machine: {why}"
    ))
    .code("no-browser")
}

/// `main.cjs` and its packages, from a `.tar.gz`.
pub(crate) async fn deliver(
    source: &Source,
    folder: &Path,
    environment: &Arc<Environment>,
) -> Result<()> {
    fill(folder, async |new: &Path| {
        download(source, &new.join(PACKED), environment).await?;
        unpack(new, None, environment).await
    })
    .await
}

/// Only the program: the package manager and all else beside it is not needed.
pub(crate) async fn deliver_node(
    runtime: &Runtime,
    data: &Path,
    environment: &Arc<Environment>,
) -> Result<()> {
    let delivered = fill(&runtime.folder(data), async |new: &Path| match &runtime.member {
        Some(member) => {
            download(&runtime.source, &new.join(PACKED), environment).await?;
            unpack(new, Some(member), environment).await
        }
        None => download(&runtime.source, &new.join("node.exe"), environment).await,
    })
    .await;
    if let Err(error) = delivered {
        let message = format!("{} Or install Node.js 22 or newer on it.", error.message());
        return Err(Error::unavailable(message).code("no-node").source_error(error));
    }
    // Those of earlier engines.
    if let Ok(mut entries) = tokio::fs::read_dir(data).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with("node-v") && *name != *runtime.name {
                remove(&entry.path()).await;
            }
        }
    }
    Ok(())
}

/// Fill `folder`, all of it or nothing.
async fn fill(folder: &Path, with: impl AsyncFnOnce(&Path) -> Result<()>) -> Result<()> {
    let new = folder.with_extension(format!("new-{}", std::process::id()));
    let failed = "The browser's folder cannot be used.";
    remove(&new).await;
    tokio::fs::create_dir_all(&new).await.context(Kind::Unavailable, failed)?;
    let delivered = async {
        with(&new).await?;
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

async fn unpack(folder: &Path, member: Option<&str>, environment: &Arc<Environment>) -> Result<()> {
    let tar =
        environment.find("tar").await.ok_or_else(|| not_delivered("there is no tar on it."))?;
    // A name without a drive: some tars take `C:` for a computer.
    let unpack = Spec::new(tar, folder, environment.clone()).args(["-xzf", PACKED]).args(member);
    if !run(&unpack, 4096, PATIENCE).await?.exit.success() {
        return Err(not_delivered("there may be no space on its disk."));
    }
    tokio::fs::remove_file(folder.join(PACKED))
        .await
        .context(Kind::Unavailable, "The browser's folder cannot be used.")
}

async fn download(source: &Source, to: &Path, environment: &Arc<Environment>) -> Result<()> {
    let folder = to.parent().unwrap_or(to);
    let name = to.file_name().unwrap_or_default();
    let spec = if let Some(curl) = environment.find("curl").await {
        let patience = ["--connect-timeout", "10", "--speed-limit", "1000", "--speed-time", "20"];
        Spec::new(curl, folder, environment.clone())
            .arg("-fsSL")
            .args(patience)
            .arg("-o")
            .arg(name)
            .arg(&source.url)
    } else if let Some(wget) = environment.find("wget").await {
        Spec::new(wget, folder, environment.clone())
            .args(["-q", "-T", "20", "-t", "1", "-O"])
            .arg(name)
            .arg(&source.url)
    } else {
        return Err(not_delivered(
            "it has neither curl nor wget. Install one of them, then try again.",
        ));
    };
    let done = run(&spec, 4096, PATIENCE).await?;
    if !done.exit.success() {
        tracing::warn!(url = source.url, stderr = %done.stderr, "a part of the browser was not downloaded");
        let from = source.url.split('/').nth(2).unwrap_or_default();
        return Err(not_delivered(format_args!(
            "it could not be downloaded from {from}. Check the internet access of this machine.",
        )));
    }
    let (file, digest) = (to.to_owned(), source.digest.clone());
    let is_right = tokio::task::spawn_blocking(move || {
        let (mut file, mut found) = (fs::File::open(file)?, Sha256::new());
        let mut part = vec![0; 1 << 16];
        loop {
            match file.read(&mut part)? {
                0 => break,
                read => found.update(&part[..read]),
            }
        }
        let found: String = found.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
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
