//! A pseudo terminal with a program in it.
//!
//! Three things block: reading output, waiting for the end and, rarely,
//! writing input. The first two have a small thread each for as long as the
//! program runs; input borrows one only while there is something to write.

use crate::{Size, os::Tree};
use base::{Context, Error, Kind, Result};
use parking_lot::Mutex;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    io::{Read, Write},
    path::PathBuf,
    sync::{Arc, OnceLock, Weak, mpsc},
    time::Duration,
};
use tokio::runtime::Handle;

/// Input that waits for the program to read it. Typing never gets near this;
/// a paste into a program that has stopped reading does.
const INPUT_LIMIT: usize = 1024 * 1024;
/// How long a program may take to clean up after its terminal was closed.
const PATIENCE: Duration = Duration::from_millis(1500);
/// How long the system may take to end what it was told to.
const KILL: Duration = Duration::from_secs(2);
/// How long to wait for the rest of the output once the program has ended.
const DRAIN: Duration = Duration::from_secs(5);

#[derive(Clone, Debug)]
pub struct Launch {
    /// Absolute.
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    /// The whole environment.
    pub vars: BTreeMap<OsString, OsString>,
}

/// Told what happens, on the terminal's own threads.
pub trait Sink: Send + Sync + 'static {
    fn output(&self, bytes: &[u8]);
    /// Some input has reached the program's terminal.
    fn wrote(&self);
    /// All output was delivered before this. `code` is `None` when a signal
    /// ended it. `left` is given if something that it started is still running.
    fn exited(&self, code: Option<i32>, left: Option<Pty>);
}

#[derive(Clone)]
pub struct Pty {
    console: Arc<Console>,
    input: Arc<Input>,
}

struct Console {
    /// Taken to close it.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    tree: Tree,
}

impl Console {
    /// On Windows this ends the output and tells the programs to leave. Older
    /// versions return from it only when all output was read, so nobody may be
    /// kept waiting for the lock meanwhile.
    fn close(&self) {
        let master = self.master.lock().take();
        drop(master);
    }
}

/// A started program whose output nobody reads yet.
pub struct Started {
    pty: Pty,
    reader: Box<dyn Read + Send>,
    /// Dropped once the program has ended, for `reader` to end too.
    #[cfg(unix)]
    stop: std::os::unix::net::UnixStream,
    child: Box<dyn portable_pty::Child + Send + Sync>,
}

/// Start the program. Takes tens of milliseconds, so not on an async thread.
pub fn start(launch: &Launch, size: Size, runtime: Handle) -> Result<Started> {
    if !launch.cwd.is_dir() {
        return Err(
            Error::not_found("The working directory no longer exists.").code("missing-directory")
        );
    }
    #[cfg(windows)]
    crate::os::allow_interrupts();
    let failed = "A terminal could not be opened.";
    let pair = native_pty_system().openpty(pty_size(size)).context(Kind::Internal, failed)?;
    let mut command = CommandBuilder::new(&launch.program);
    command.args(&launch.args);
    command.cwd(&launch.cwd);
    command.env_clear();
    for (key, value) in &launch.vars {
        command.env(key, value);
    }
    let name = launch.program.file_stem().unwrap_or_default().to_string_lossy();
    let child = pair
        .slave
        .spawn_command(command)
        .context(Kind::Unavailable, format!("{name} could not be started."))
        .map_err(|error| error.code("start-failed"))?;
    // Holding our end of the slave would keep the output from ending.
    drop(pair.slave);
    let tree = Tree::of(&*child).context(Kind::Internal, failed)?;
    #[cfg(windows)]
    let reader = pair.master.try_clone_reader().context(Kind::Internal, failed)?;
    #[cfg(unix)]
    let (stop, stopped) = std::os::unix::net::UnixStream::pair().context(Kind::Internal, failed)?;
    #[cfg(unix)]
    let reader = crate::os::reader(&*pair.master, stopped).context(Kind::Internal, failed)?;
    let writer = pair.master.take_writer().context(Kind::Internal, failed)?;
    let console = Arc::new(Console { master: Mutex::new(Some(pair.master)), tree });
    let pending = Pending { queue: Vec::new(), written: 0, writer: Some(writer), open: true };
    let input = Arc::new(Input { pending: Mutex::new(pending), sink: OnceLock::new(), runtime });
    Ok(Started {
        pty: Pty { console, input },
        reader,
        #[cfg(unix)]
        stop,
        child,
    })
}

impl Started {
    pub fn pty(&self) -> Pty {
        self.pty.clone()
    }

    /// Begin delivering output. The program may already wait for an answer.
    pub fn run(self, sink: Arc<dyn Sink>) -> Result<()> {
        let pty = self.pty();
        self.watch(sink).inspect_err(|_| {
            // Nobody would notice how it goes on.
            pty.console.tree.kill(KILL);
            pty.console.close();
        })
    }

    fn watch(self, sink: Arc<dyn Sink>) -> Result<()> {
        let Self { pty, mut reader, mut child, .. } = self;
        let failed = "A terminal thread could not start.";
        // It owns us, not the other way round.
        let _ = pty.input.sink.set(Arc::downgrade(&sink));
        let (drained, finished) = mpsc::channel::<()>();
        let output = sink.clone();
        std::thread::Builder::new()
            .name("terminal-output".into())
            .stack_size(256 * 1024)
            .spawn(move || {
                let mut buffer = vec![0; 32 * 1024];
                // Both an error and an empty read mean the other side is gone.
                while let Ok(read @ 1..) = reader.read(&mut buffer) {
                    output.output(&buffer[..read]);
                }
                drop(drained);
            })
            .context(Kind::Internal, failed)?;
        std::thread::Builder::new()
            .name("terminal-exit".into())
            .stack_size(256 * 1024)
            .spawn(move || {
                let status = child.wait();
                // What it left running ends with its terminal.
                let gone = pty.console.tree.kill(KILL);
                pty.input.close();
                pty.console.close();
                #[cfg(unix)]
                drop(self.stop);
                let _ = finished.recv_timeout(DRAIN);
                let code = match status {
                    Ok(status) if status.signal().is_none() => Some(status.exit_code() as i32),
                    _ => None,
                };
                sink.exited(code, (!gone).then_some(pty));
            })
            .context(Kind::Internal, failed)?;
        Ok(())
    }
}

impl Pty {
    /// Queue input. Returns the position in the input stream it ends at, which
    /// [`Pty::written`] passes once it was handed over.
    pub fn write(&self, bytes: &[u8]) -> Result<u64> {
        let mut pending = self.input.pending.lock();
        if !pending.open {
            return Err(Error::conflict("The terminal has ended.").code("terminal-ended"));
        }
        if pending.queue.len() + bytes.len() > INPUT_LIMIT {
            return Err(
                Error::unavailable("The program is not reading its input.").code("input-full")
            );
        }
        pending.queue.extend_from_slice(bytes);
        if let Some(writer) = pending.writer.take() {
            let input = self.input.clone();
            self.input.runtime.spawn_blocking(move || input.drain(writer));
        }
        Ok(pending.written + pending.queue.len() as u64)
    }
    pub fn written(&self) -> u64 {
        self.input.pending.lock().written
    }

    /// May block: see `Terminal::apply_size`.
    pub fn resize(&self, size: Size) -> Result<()> {
        match &*self.console.master.lock() {
            Some(master) => master
                .resize(pty_size(size))
                .context(Kind::Internal, "The terminal could not be resized."),
            // It has ended. There is nothing left to resize.
            None => Ok(()),
        }
    }

    /// Close the terminal as if its window was closed, then insist. Resolves
    /// once this has been asked for; the end itself is reported to the sink.
    pub async fn close(&self, ended: impl Future<Output = ()>) {
        let console = self.console.clone();
        // Not waited for, as this may take until the programs have reacted.
        drop(tokio::task::spawn_blocking(move || {
            #[cfg(unix)]
            console.tree.hang_up();
            #[cfg(windows)]
            console.close();
        }));
        if tokio::time::timeout(PATIENCE, ended).await.is_err() {
            self.kill().await;
        }
    }
    /// End everything in the terminal. False if something is still there.
    pub async fn kill(&self) -> bool {
        let console = self.console.clone();
        tokio::task::spawn_blocking(move || console.tree.kill(KILL)).await.unwrap_or(false)
    }

    /// Blocking.
    pub fn listeners(&self) -> std::io::Result<Vec<crate::os::Listener>> {
        self.console.tree.listeners()
    }
}

struct Input {
    pending: Mutex<Pending>,
    sink: OnceLock<Weak<dyn Sink>>,
    runtime: Handle,
}

struct Pending {
    queue: Vec<u8>,
    /// Bytes taken from the queue and written.
    written: u64,
    /// Away while a thread is writing.
    writer: Option<Box<dyn Write + Send>>,
    open: bool,
}

impl Input {
    fn drain(&self, mut writer: Box<dyn Write + Send>) {
        loop {
            let bytes = {
                let mut pending = self.pending.lock();
                if pending.queue.is_empty() {
                    pending.writer = Some(writer);
                    return;
                }
                std::mem::take(&mut pending.queue)
            };
            let sent = writer.write_all(&bytes).and_then(|()| writer.flush());
            {
                let mut pending = self.pending.lock();
                pending.written += bytes.len() as u64;
                if sent.is_err() {
                    pending.open = false;
                    pending.queue.clear();
                }
            }
            if let Some(sink) = self.sink.get().and_then(Weak::upgrade) {
                sink.wrote();
            }
        }
    }
    fn close(&self) {
        let writer = {
            let mut pending = self.pending.lock();
            pending.open = false;
            pending.queue.clear();
            pending.writer.take()
        };
        // On Unix this still writes something, so not under the lock.
        drop(writer);
    }
}

fn pty_size(size: Size) -> PtySize {
    PtySize { rows: size.rows, cols: size.cols, pixel_width: 0, pixel_height: 0 }
}
