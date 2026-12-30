//! Taking Elevenex off a machine again.

use crate::{
    home::Home,
    reach::{self, As, Following, Usage},
};
use base::{Context, Error, Kind, Result};
use std::{fs, io, path::Path, time::Duration};
use tokio::time::timeout;

/// Stop the engine and delete everything it was brought with. What people worked
/// on stays unless `with_data` is set: projects, conversations and settings.
/// Checkouts are never touched. With `anyway` also if somebody uses the engine.
pub async fn remove(home: &Home, with_data: bool, anyway: bool) -> Result<()> {
    if home.path().join("run").is_dir() {
        let key = home.prepare()?;
        let place = home.place(&key)?;
        if let Some(stream) = place.connect(&key).await? {
            let (mut following, about) = Following::begin(stream, As::Onlooker).await?;
            let stopped = match place.connect(&key).await? {
                Some(stream) => reach::stop(stream, anyway).await?,
                None => true,
            };
            if !stopped {
                return Err(Error::conflict(format!(
                    "Elevenex is in use here: {}. Add --anyway to stop that.",
                    described(about.usage)
                )));
            }
            let _ = timeout(Duration::from_secs(10), async {
                while let Ok(Some(_)) = following.next().await {}
            })
            .await;
        }
    }
    #[cfg(windows)]
    crate::start::forget(home).await;
    let mut names = vec!["current", "connect", "run", "engines"];
    if with_data {
        names.push("data");
    }
    for name in names {
        let path = home.path().join(name);
        delete(&path)
            .context(Kind::Unavailable, format!("{} cannot be deleted.", path.display()))?;
    }
    // Only if nothing is left in it.
    let _ = fs::remove_dir(home.path());
    Ok(())
}

fn described(usage: Usage) -> String {
    let Usage { desktops, agents, terminals, apps } = usage;
    let counted =
        [(desktops, "computer"), (agents, "agent"), (terminals, "terminal"), (apps, "app")];
    let counted = counted.into_iter().filter(|(count, _)| *count > 0);
    let parts: Vec<String> = counted
        .map(|(count, what)| format!("{count} {what}{}", if count == 1 { "" } else { "s" }))
        .collect();
    parts.join(", ")
}

fn delete(path: &Path) -> io::Result<()> {
    let deleted = match fs::symlink_metadata(path) {
        Ok(found) if found.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    match deleted {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        // Windows keeps the program that is doing this.
        Err(error) if cfg!(windows) && path.ends_with("engines") => {
            tracing::debug!(%error, "this program stays");
            Ok(())
        }
        done => done,
    }
}
