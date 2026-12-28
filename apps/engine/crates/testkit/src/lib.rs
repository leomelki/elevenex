//! What the tests of several crates need.

use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use tempfile::TempDir;

/// A folder for one test, deleted when dropped.
///
/// Windows refuses to delete what is still open, and a test's background tasks
/// can outlive its folder by a moment. So every folder of a test process lives
/// under one root, and the next run removes the roots of processes that ended.
///
/// # Errors
/// If the folder cannot be created.
pub fn folder() -> io::Result<TempDir> {
    named("t")
}

/// The same with a name that starts like this, to test paths with spaces and
/// letters beyond ASCII.
///
/// # Errors
/// If the folder cannot be created.
pub fn named(prefix: &str) -> io::Result<TempDir> {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    let root = match ROOT.get() {
        Some(root) => root,
        None => {
            let all = std::env::temp_dir().join(shared_name());
            fs::create_dir_all(&all)?;
            sweep(&all);
            let own = own_root(&all)?;
            ROOT.get_or_init(|| own)
        }
    };
    tempfile::Builder::new().prefix(prefix).rand_bytes(5).tempdir_in(root)
}

/// Put a program somewhere else. A copy that another thread still has open for
/// writing while it starts something cannot be run on Linux ("text file busy"),
/// so this makes a link.
///
/// # Errors
/// If neither a link nor a copy can be made.
pub fn put_program(from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<()> {
    let (from, to) = (from.as_ref(), to.as_ref());
    fs::hard_link(from, to).or_else(|_| fs::copy(from, to).map(drop))
}

/// Everyone on a Linux computer has the same folder for temporary files, and
/// nobody can write in what someone else created there.
fn shared_name() -> String {
    let user = if cfg!(target_os = "linux") { std::env::var("USER").ok() } else { None };
    user.map_or_else(|| "elevenex-tests".into(), |user| format!("elevenex-tests-{user}"))
}

/// A new root, locked for as long as this process lives.
fn own_root(all: &Path) -> io::Result<PathBuf> {
    let root = tempfile::Builder::new().prefix("").rand_bytes(5).tempdir_in(all)?.keep();
    // Under another name until it is locked: a process that tidies up right now
    // would take an unlocked one for a leftover.
    let new = root.with_extension("new");
    let lock = File::create(&new)?;
    lock.lock()?;
    fs::rename(new, root.with_extension("lock"))?;
    // The system releases it when the process ends, however it ends.
    std::mem::forget(lock);
    Ok(root)
}

/// Remove what ended processes left. Failing to is no reason to fail a test.
fn sweep(all: &Path) {
    for entry in fs::read_dir(all).into_iter().flatten().flatten() {
        let lock = entry.path();
        if lock.extension().is_none_or(|extension| extension != "lock") {
            continue;
        }
        let ended = File::open(&lock).is_ok_and(|file| file.try_lock().is_ok());
        if ended && remove(&lock.with_extension("")).is_ok() {
            let _ = fs::remove_file(&lock);
        }
    }
}

/// Git marks its objects read-only, which stops Windows from deleting them.
fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sweeps_what_an_ended_process_left_and_nothing_in_use() {
        let all = tempfile::tempdir().unwrap();
        let mine = own_root(all.path()).unwrap();
        let left = all.path().join("ended");
        fs::create_dir_all(left.join("deep")).unwrap();
        fs::write(left.join("deep/file"), "x").unwrap();
        fs::write(all.path().join("ended.lock"), "").unwrap();
        sweep(all.path());
        assert!(!left.exists() && !all.path().join("ended.lock").exists());
        assert!(mine.exists());
        assert!(folder().unwrap().path().exists());
    }
}
