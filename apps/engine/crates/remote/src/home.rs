//! What Elevenex keeps on a machine that is reached from other computers.
//!
//! ```text
//!  ~/.elevenex/server/              only its user may enter
//!    current                        leads to the newest engine, for people and services
//!    engines/<version>/             each version that a desktop brought, complete
//!      elevenex-engine              and never changed
//!      browser-host/ app-host/      added when they are used for the first time
//!    data/                          of the one engine that runs at a time
//!    run/key                        whoever knows it may use the engine
//!    run/engine.sock                where it answers; a named pipe on Windows
//!    run/starting                   locked while somebody starts an engine
//!    run/failed                     why the last one did not start
//!    run/agent.sock                 leads to the SSH agent of a connected desktop
//! ```
//!
//! On Windows it is `%LOCALAPPDATA%\Elevenex\server`, which other users cannot
//! open. A program finds its home from where it lies itself, so there is nothing
//! to configure and tests have homes of their own.

use crate::{
    PROTOCOL,
    key::{Key, is_hex},
    reach::Place,
};
use base::{Context, Error, Kind, Result};
use std::{
    cmp::Ordering,
    fmt,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    str::FromStr,
    time::{Duration, SystemTime},
};

pub const PROGRAM: &str = if cfg!(windows) { "elevenex-engine.exe" } else { "elevenex-engine" };
const FAILED: &str = "Elevenex cannot use its folder on this machine.";
/// A version nobody has used for this long is deleted. Bringing it again takes seconds.
const UNUSED: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// Names an engine: what it speaks, when its source was committed (or, in
/// development, when it was built) and the beginning of its checksum. It is the
/// name of its folder, `<protocol>-<seconds>-<16 hex digits>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub protocol: u32,
    pub built: u64,
    pub digest: String,
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}-{}-{}", self.protocol, self.built, self.digest)
    }
}

impl FromStr for Version {
    type Err = Error;
    fn from_str(text: &str) -> Result<Self> {
        let mut parts = text.split('-');
        let version = (|| {
            let version = Self {
                protocol: parts.next()?.parse().ok()?,
                built: parts.next()?.parse().ok()?,
                digest: parts.next().filter(|hex| hex.len() == 16 && is_hex(hex))?.to_owned(),
            };
            // One spelling, or one engine could lie in two folders.
            (parts.next().is_none() && version.to_string() == text).then_some(version)
        })();
        version.ok_or_else(|| Error::invalid("This is not the version of an engine."))
    }
}

impl Version {
    /// Which of two is newer. Engines built from one commit are equally new.
    pub fn age(&self, other: &Self) -> Ordering {
        self.built.cmp(&other.built)
    }
}

#[derive(Clone, Debug)]
pub struct Home(PathBuf);

impl Home {
    /// The home that this program was installed in, and which engine it is.
    pub fn of_this_program() -> Result<(Self, Version)> {
        let program = std::env::current_exe()?;
        let found = (|| {
            let folder = program.parent()?;
            let version = folder.file_name()?.to_str()?.parse().ok()?;
            let engines = folder.parent().filter(|parent| parent.ends_with("engines"))?;
            Some((Self(engines.parent()?.to_owned()), version))
        })();
        found.ok_or_else(|| Error::invalid("This engine was not installed for other computers."))
    }

    /// The home of this user, for whoever starts the program from somewhere else.
    pub fn usual() -> Result<Self> {
        let (variable, folder) = if cfg!(windows) {
            ("LOCALAPPDATA", r"Elevenex\server")
        } else {
            ("HOME", ".elevenex/server")
        };
        let base = std::env::var_os(variable).map(PathBuf::from).filter(|path| path.is_absolute());
        let base = base.ok_or_else(|| Error::invalid("This user has no home directory."))?;
        Ok(Self(base.join(folder)))
    }

    #[cfg(all(test, unix))]
    pub(crate) fn at(path: PathBuf) -> Self {
        Self(path)
    }

    /// Put this program where desktops would have put it.
    pub fn install_this_program(&self, built: u64) -> Result<Version> {
        use sha2::{Digest, Sha256};
        self.prepare()?;
        let program = std::env::current_exe()?;
        let digest: String = Sha256::digest(fs::read(&program)?)
            .iter()
            .take(8)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let version = Version { protocol: PROTOCOL, built, digest };
        let folder = self.program(&version).with_file_name("");
        if !self.program(&version).is_file() {
            let new = self.0.join("engines").join(format!(".new-{}", std::process::id()));
            fs::create_dir_all(&new).context(Kind::Unavailable, FAILED)?;
            let installed =
                fs::copy(&program, new.join(PROGRAM)).and_then(|_| fs::rename(&new, &folder));
            let _ = fs::remove_dir_all(&new);
            if !self.program(&version).is_file() {
                installed.context(Kind::Unavailable, FAILED)?;
            }
        }
        Ok(version)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
    pub fn data(&self) -> PathBuf {
        self.0.join("data")
    }
    pub fn run(&self, name: &str) -> PathBuf {
        self.0.join("run").join(name)
    }
    pub fn program(&self, version: &Version) -> PathBuf {
        self.0.join("engines").join(version.to_string()).join(PROGRAM)
    }

    /// Make sure of the folders and the key.
    pub fn prepare(&self) -> Result<Key> {
        for folder in [self.0.clone(), self.0.join("run"), self.data()] {
            private_folder(&folder).context(Kind::Unavailable, FAILED)?;
        }
        self.key().context(Kind::Unavailable, FAILED)
    }

    fn key(&self) -> io::Result<Key> {
        let path = self.run("key");
        let read = || {
            let text = fs::read_to_string(&path)?;
            Key::new(text).ok_or_else(|| io::Error::other("the key is damaged"))
        };
        match read() {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            known => return known,
        }
        // Complete or not there at all, and the first of two stays.
        let new = self.run(&format!("key.{}", std::process::id()));
        let written =
            write_private(&new, Key::random().text()).and_then(|()| fs::hard_link(&new, &path));
        let _ = fs::remove_file(&new);
        match written {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => Err(error),
            _ => read(),
        }
    }

    /// Where the engine of this home answers.
    pub fn place(&self, key: &Key) -> Result<Place> {
        #[cfg(unix)]
        {
            let _ = key;
            let path = self.run("engine.sock");
            // The kernel has no room for longer ones on some systems.
            if path.as_os_str().len() > 100 {
                return Err(Error::invalid(
                    "The path of the home directory is too long for Elevenex on this machine.",
                ));
            }
            Ok(Place::Socket(path))
        }
        #[cfg(windows)]
        {
            // The name says nothing about the key, and nobody can guess it.
            use sha2::{Digest, Sha256};
            let name = Sha256::new().chain_update("pipe ").chain_update(key.text()).finalize();
            let name: String = name.iter().take(16).map(|byte| format!("{byte:02x}")).collect();
            Ok(Place::Pipe(format!(r"\\.\pipe\elevenex-engine-{name}")))
        }
    }

    #[cfg(unix)]
    pub fn current(&self) -> PathBuf {
        self.0.join("current")
    }

    /// Every engine that is installed, the newest first.
    pub fn engines(&self) -> Vec<Version> {
        let folders = fs::read_dir(self.0.join("engines")).into_iter().flatten().flatten();
        let mut engines: Vec<Version> = folders
            .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
            .filter(|version| self.program(version).is_file())
            .collect();
        engines.sort_by(|a, b| b.age(a));
        engines
    }

    /// The engine to start for a desktop that brought `own`: whatever is newest
    /// among those it can talk to, so that desktops of different ages agree.
    pub fn best(&self, own: &Version) -> Version {
        let mut engines = self.engines().into_iter();
        let best = engines.find(|version| version.protocol == own.protocol);
        best.filter(|best| best.age(own).is_gt()).unwrap_or_else(|| own.clone())
    }

    /// Delete the engines that no desktop has brought or used for a while.
    pub fn tidy(&self, keep: &[&Version]) {
        let mark = File::create(self.program(keep[0]).with_file_name("used"));
        let _ = mark.and_then(|mark| mark.set_modified(SystemTime::now()));
        let engines = self.engines();
        // Somebody may have it in a service, and the next desktop starts it.
        let newest = engines.first().cloned();
        #[cfg(unix)]
        if let Some(newest) = &newest
            && let Err(error) =
                lead(&self.current(), &self.0.join("engines").join(newest.to_string()))
        {
            tracing::warn!(%error, "the newest engine has no name of its own");
        }
        for version in engines {
            let folder = self.0.join("engines").join(version.to_string());
            let used = [folder.join("used"), folder.clone()];
            let used = used.iter().find_map(|path| fs::metadata(path).ok()?.modified().ok());
            let unused = used.and_then(|used| SystemTime::now().duration_since(used).ok());
            if !keep.contains(&&version)
                && newest.as_ref() != Some(&version)
                && unused.is_some_and(|unused| unused > UNUSED)
            {
                delete(&folder);
            }
        }
        // Uploads that were cut off.
        for entry in fs::read_dir(self.0.join("engines")).into_iter().flatten().flatten() {
            let old = entry.metadata().and_then(|metadata| metadata.modified()).ok();
            let old = old.and_then(|at| SystemTime::now().duration_since(at).ok());
            if entry.file_name().to_string_lossy().starts_with(".new-")
                && old.is_some_and(|old| old > Duration::from_secs(60 * 60))
            {
                delete(&entry.path());
            }
        }
    }
}

/// Make a link in one step: somebody may follow it at any moment.
#[cfg(unix)]
pub(crate) fn lead(link: &Path, to: &Path) -> io::Result<()> {
    let new = link.with_extension(std::process::id().to_string());
    let _ = fs::remove_file(&new);
    std::os::unix::fs::symlink(to, &new)?;
    fs::rename(&new, link)
}

/// On Windows a program that still runs cannot be deleted. It goes first, so
/// that what is left is either whole or no engine any more.
fn delete(folder: &Path) {
    let deleted = match fs::remove_file(folder.join(PROGRAM)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => fs::remove_dir_all(folder),
    };
    if let Err(error) = deleted {
        tracing::debug!(%error, ?folder, "an old engine was not deleted");
    }
}

#[cfg(unix)]
fn private_folder(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    if fs::metadata(path)?.permissions().mode() & 0o077 != 0 {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}
#[cfg(windows)]
fn private_folder(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)
}

pub(crate) fn write_private(path: &Path, text: &str) -> io::Result<()> {
    let mut options = File::options();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(protocol: u32, built: u64, digit: char) -> Version {
        Version { protocol, built, digest: digit.to_string().repeat(16) }
    }
    fn install(home: &Home, version: &Version) {
        let program = home.program(version);
        fs::create_dir_all(program.parent().unwrap()).unwrap();
        fs::write(program, "").unwrap();
    }

    #[test]
    fn a_version_has_one_name() {
        let good = "3-1790000000-0123456789abcdef";
        assert_eq!(good.parse::<Version>().unwrap().to_string(), good);
        for bad in [
            "",
            "3",
            "03-1-0123456789abcdef",
            "3-1-0123456789ABCDEF",
            "3-1-01",
            &format!("{good}-1"),
        ] {
            assert!(bad.parse::<Version>().is_err(), "{bad}");
        }
    }

    #[test]
    fn everybody_agrees_on_the_newest_engine_they_can_talk_to() {
        let folder = testkit::folder().unwrap();
        let home = Home(folder.path().to_owned());
        let (old, new, other) = (version(1, 10, 'a'), version(1, 20, 'b'), version(2, 30, 'c'));
        for version in [&old, &new, &other] {
            install(&home, version);
        }
        assert_eq!(home.best(&old), new);
        assert_eq!(home.best(&new), new);
        assert_eq!(home.best(&other), other);
        // Equally new, as two builds of one commit are: the desktop brought its own.
        let twin = version(1, 20, 'd');
        install(&home, &twin);
        assert_eq!(home.best(&twin), twin);
    }

    #[test]
    fn keeps_one_key_and_deletes_what_nobody_used() {
        let folder = testkit::folder().unwrap();
        let home = Home(folder.path().join("server"));
        let key = home.prepare().unwrap();
        assert!(home.prepare().unwrap() == key);
        assert_eq!(home.place(&key).unwrap(), home.place(&key).unwrap());

        let (old, used, own) = (version(1, 10, 'a'), version(1, 11, 'b'), version(1, 12, 'c'));
        let long_ago = SystemTime::now() - 2 * UNUSED;
        for version in [&old, &used, &own] {
            install(&home, version);
            let mark = home.program(version).with_file_name("used");
            File::create(mark).unwrap().set_modified(long_ago).unwrap();
        }
        home.tidy(&[&used, &own]);
        home.tidy(&[&own]);
        assert_eq!(home.engines(), [own, used]);
    }
}
