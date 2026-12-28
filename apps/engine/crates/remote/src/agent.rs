//! The SSH agent that a desktop lends this machine, for Git over SSH.
//!
//! sshd makes a socket for every connection that forwards an agent. The engine
//! outlives them, so its children are told of one path that never changes, and
//! that leads to the agent of a desktop that is connected.

use crate::home::Home;
use std::{
    fs, io,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
};

/// One connection lends its agent while this exists.
pub struct Lent {
    home: Home,
    own: PathBuf,
}

impl Lent {
    pub fn new(home: &Home) -> Option<Self> {
        let agent = PathBuf::from(std::env::var_os("SSH_AUTH_SOCK")?);
        let stable = home.run("agent.sock");
        if !agent.is_absolute() || agent == stable {
            return None;
        }
        let own = home.run("agents").join(std::process::id().to_string());
        let lent = fs::create_dir_all(own.parent()?).and_then(|()| {
            let _ = fs::remove_file(&own);
            symlink(&agent, &own)?;
            lead(&stable, &own)
        });
        lent.inspect_err(|error| tracing::warn!(%error, "the SSH agent is not available")).ok()?;
        Some(Self { home: home.clone(), own })
    }
}

/// In one step: Git may look at any moment.
fn lead(stable: &Path, to: &Path) -> io::Result<()> {
    let new = stable.with_extension(format!("{}", std::process::id()));
    let _ = fs::remove_file(&new);
    symlink(to, &new)?;
    fs::rename(&new, stable)
}

impl Drop for Lent {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.own);
        let stable = self.home.run("agent.sock");
        // Another desktop may have an agent as well.
        if stable.exists() {
            return;
        }
        let others = fs::read_dir(self.home.run("agents")).into_iter().flatten().flatten();
        // A link of a connection that was killed leads nowhere.
        let other = others.map(|entry| entry.path()).find(|path| {
            path.exists() || {
                let _ = fs::remove_file(path);
                false
            }
        });
        let _ = match other {
            Some(other) => lead(&stable, &other),
            None => fs::remove_file(&stable),
        };
    }
}
