//! Diagnostics: standard error for whoever started the engine, and a file with
//! a fixed upper size for later.

use parking_lot::Mutex;
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use tracing_subscriber::{EnvFilter, Layer, fmt, layer::SubscriberExt, util::SubscriberInitExt};

const FILE_BYTES: u64 = 4 << 20;
/// Dependencies speak up only when something is wrong.
const LEVELS: &str = "warn,server=info,remote=info,work=info,session=info,chat=info";

/// Start logging for this process, also on standard error if somebody listens
/// there. Without a usable directory there is no file.
pub fn start(data: &Path, heard: bool) {
    let levels =
        || EnvFilter::try_from_env("ELEVENEX_LOG").unwrap_or_else(|_| EnvFilter::new(LEVELS));
    let file = Rotating::open(data.join("logs").join("engine.log"), FILE_BYTES)
        .map(|file| Shared(Arc::new(Mutex::new(file))));
    let to_file = file.as_ref().ok().map(|file| {
        let file = file.clone();
        fmt::layer().with_ansi(false).with_writer(move || file.clone()).with_filter(levels())
    });
    let to_stderr =
        heard.then(|| fmt::layer().with_ansi(false).with_writer(io::stderr).with_filter(levels()));
    let started = tracing_subscriber::registry().with(to_file).with(to_stderr).try_init();
    if let (Ok(()), Err(error)) = (started, file) {
        tracing::warn!(%error, "no log file");
    }
}

/// For a service: whoever started it keeps what it says.
#[cfg(target_os = "linux")]
pub fn to_standard_error() {
    let levels = EnvFilter::try_from_env("ELEVENEX_LOG")
        .unwrap_or_else(|_| EnvFilter::new("warn,connect=info"));
    let layer = fmt::layer().with_ansi(false).without_time().with_writer(io::stderr);
    let _ = tracing_subscriber::registry().with(layer.with_filter(levels)).try_init();
}

/// The current file and the one before it.
struct Rotating {
    path: PathBuf,
    file: File,
    size: u64,
    limit: u64,
}

impl Rotating {
    fn open(path: PathBuf, limit: u64) -> io::Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = Self::file(&path)?;
        let size = file.metadata()?.len();
        Ok(Self { path, file, size, limit })
    }

    /// Whoever else writes to it, such as a second engine that is about to be
    /// refused, adds lines and overwrites none.
    fn file(path: &Path) -> io::Result<File> {
        OpenOptions::new().create(true).append(true).open(path)
    }

    fn turn(&mut self) -> io::Result<()> {
        std::fs::rename(&self.path, self.path.with_extension("old.log"))?;
        self.file = Self::file(&self.path)?;
        self.size = 0;
        Ok(())
    }
}

#[derive(Clone)]
struct Shared(Arc<Mutex<Rotating>>);

impl Write for Shared {
    fn write(&mut self, line: &[u8]) -> io::Result<usize> {
        let mut log = self.0.lock();
        if log.size + line.len() as u64 > log.limit && log.size > 0 {
            log.turn()?;
        }
        log.file.write_all(line)?;
        log.size += line.len() as u64;
        Ok(line.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_grows_past_two_files() {
        let folder = testkit::folder().unwrap();
        let path = folder.path().join("logs/engine.log");
        let mut log = Shared(Arc::new(Mutex::new(Rotating::open(path.clone(), 100).unwrap())));
        for n in 0..50 {
            log.write_all(format!("line {n:04}\n").as_bytes()).unwrap();
        }
        let now = std::fs::read_to_string(&path).unwrap();
        assert!(now.ends_with("line 0049\n") && now.len() <= 100, "{now}");
        let before = std::fs::read_to_string(path.with_extension("old.log")).unwrap();
        assert!(before.len() <= 100 && before.starts_with("line "));
    }
}
