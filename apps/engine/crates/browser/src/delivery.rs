//! Bringing the host, and all that it needs, to a machine that has only the engine.
//! A server gets them when an agent wants a browser for the first time, not before.

use base::{Context, Error, Kind, Result};
use proc::{Environment, Spec, run};
use sha2::{Digest, Sha256};
use std::{
    fmt::Display,
    fs::File,
    io::{self, BufReader, Read, Seek},
    path::Path,
    sync::Arc,
    time::Duration,
};

/// A `.tar.gz` or `.tar.zst`, exactly this one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub url: String,
    /// SHA-256 in lowercase hex.
    pub digest: String,
}

/// It ends much sooner when nothing arrives any more.
const PATIENCE: Duration = Duration::from_secs(1200);
const UNUSABLE: &str = "The browser's folder cannot be used.";
/// Says what is in a folder. It is written last.
const LABEL: &str = "digest";

fn not_delivered(why: impl Display) -> Error {
    Error::unavailable(format!(
        "The browser for agents could not be brought to this machine: {why}"
    ))
    .code("no-browser")
}

/// Fill `folder`, all of it or nothing. Whether it was not there before.
pub(crate) async fn deliver(
    source: &Source,
    folder: &Path,
    environment: &Arc<Environment>,
) -> Result<bool> {
    let label = tokio::fs::read_to_string(folder.join(LABEL)).await;
    if label.is_ok_and(|label| label == source.digest) {
        return Ok(false);
    }
    let new = folder.with_extension(format!("new-{}", std::process::id()));
    remove(&new).await;
    tokio::fs::create_dir_all(&new).await.context(Kind::Unavailable, UNUSABLE)?;
    let delivered = async {
        download(source, &new.join("packed"), environment).await?;
        unpack(source, &new).await?;
        // What was there is another one, or not whole.
        remove(folder).await;
        tokio::fs::rename(&new, folder).await.context(Kind::Unavailable, UNUSABLE)
    };
    let delivered = delivered.await;
    if delivered.is_err() {
        remove(&new).await;
    }
    delivered.map(|()| true)
}

/// With `curl`, which knows the proxies and certificates of its network. A small
/// server may have none.
async fn download(source: &Source, to: &Path, environment: &Arc<Environment>) -> Result<()> {
    let failed = |why: &dyn Display| {
        tracing::warn!(url = source.url, %why, "a part of the browser was not downloaded");
        let from = source.url.split('/').nth(2).unwrap_or_default();
        not_delivered(format_args!(
            "it could not be downloaded from {from}. Check the internet access of this machine."
        ))
    };
    let Some(curl) = environment.find("curl").await else {
        #[cfg(target_os = "linux")]
        return Box::pin(crate::fetch::fetch(&source.url, to))
            .await
            .map_err(|error| failed(&error));
        #[cfg(not(target_os = "linux"))]
        return Err(failed(&"there is no curl"));
    };
    let spec = Spec::new(curl, to.parent().unwrap_or(to), environment.clone())
        .args(["-fsSL", "--connect-timeout", "10", "--speed-limit", "1000", "--speed-time", "20"])
        .arg("-o")
        .arg(to)
        .arg(&source.url);
    let done = run(&spec, 4096, PATIENCE).await?;
    if done.exit.success() { Ok(()) } else { Err(failed(&done.stderr)) }
}

async fn unpack(source: &Source, folder: &Path) -> Result<()> {
    let (folder, digest) = (folder.to_owned(), source.digest.clone());
    let zipped = source.url.ends_with(".gz");
    let unpacked = tokio::task::spawn_blocking(move || {
        let packed = folder.join("packed");
        let mut file = File::open(&packed).context(Kind::Unavailable, UNUSABLE)?;
        if sum(&mut file).context(Kind::Unavailable, UNUSABLE)? != digest {
            return Err(not_delivered(
                "something else arrived than what was asked for. Try again.",
            ));
        }
        let unpacked = file.rewind().and_then(|()| {
            let file = BufReader::new(file);
            let reader: Box<dyn Read> = if zipped {
                Box::new(flate2::read::GzDecoder::new(file))
            } else {
                Box::new(ruzstd::decoding::StreamingDecoder::new(file).map_err(io::Error::other)?)
            };
            tar::Archive::new(reader).unpack(&folder)
        });
        unpacked.map_err(|error| {
            not_delivered("there may be no space on its disk.").source_error(error)
        })?;
        std::fs::remove_file(packed)
            .and_then(|()| std::fs::write(folder.join(LABEL), digest))
            .context(Kind::Unavailable, UNUSABLE)
    });
    unpacked.await.context(Kind::Internal, "The download could not be unpacked.")?
}

fn sum(file: &mut File) -> io::Result<String> {
    let (mut sum, mut part) = (Sha256::new(), vec![0; 1 << 16]);
    loop {
        match file.read(&mut part)? {
            0 => return Ok(sum.finalize().iter().map(|byte| format!("{byte:02x}")).collect()),
            read => sum.update(&part[..read]),
        }
    }
}

async fn remove(folder: &Path) {
    let _ = tokio::fs::remove_dir_all(folder).await;
}
