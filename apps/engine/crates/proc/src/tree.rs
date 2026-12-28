//! Ending a process together with its descendants.

#[cfg(windows)]
pub use windows::{Tree, adopt_engine};

#[cfg(unix)]
pub use unix::{Tree, adopt_engine};

#[cfg(windows)]
#[allow(unsafe_code)]
mod windows {
    use base::{Error, Result};
    use std::{io, os::windows::io::RawHandle, ptr::null};
    use tokio::process::Command;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                SetInformationJobObject, TerminateJobObject,
            },
            Threading::{CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, GetCurrentProcess},
        },
    };

    /// A job object. Closing it ends every process inside.
    pub struct Tree(HANDLE);

    // SAFETY: a job handle is a kernel reference usable from any thread.
    unsafe impl Send for Tree {}
    // SAFETY: the calls made through `&self` are thread-safe in the kernel.
    unsafe impl Sync for Tree {}

    impl Tree {
        pub fn prepare(command: &mut Command) {
            command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
        }

        fn new() -> io::Result<Self> {
            // SAFETY: null attributes and name are documented as valid.
            let handle = unsafe { CreateJobObjectW(null(), null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = Self(handle);
            // SAFETY: plain data for which all zeroes means "no limits".
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: the pointer and size describe `limits`, which outlives the call.
            let set = unsafe {
                SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    size_of_val(&limits) as u32,
                )
            };
            if set == 0 { Err(io::Error::last_os_error()) } else { Ok(job) }
        }

        fn assign(&self, process: HANDLE) -> io::Result<()> {
            // SAFETY: both handles are open for the duration of the call.
            match unsafe { AssignProcessToJobObject(self.0, process) } {
                0 => Err(io::Error::last_os_error()),
                _ => Ok(()),
            }
        }

        /// A process that already exited has nothing left to own.
        pub fn of(child: &tokio::process::Child) -> Result<Self> {
            let failed =
                |error| Error::internal("A process could not be supervised.").source_error(error);
            let job = Self::new().map_err(failed)?;
            let handle: Option<RawHandle> = child.raw_handle();
            if let Some(handle) = handle
                && let Err(error) = job.assign(handle)
            {
                // ACCESS_DENIED here means it exited between the two calls. The
                // engine's own job still covers anything it left behind.
                tracing::debug!(%error, "process left before it was assigned to a job");
            }
            Ok(job)
        }

        /// Windows has no polite signal for windowless processes. Closing
        /// stdin, which the caller already did, is the request to leave.
        pub fn ask(&self) {}

        pub fn kill(&self) {
            // SAFETY: the handle is open until drop. Failure means it is empty.
            unsafe { TerminateJobObject(self.0, 1) };
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            // SAFETY: closed exactly once. KILL_ON_JOB_CLOSE ends the members.
            unsafe { CloseHandle(self.0) };
        }
    }

    /// Put the engine in a job of its own, so that every descendant dies with
    /// it even after a crash. Call once at start-up.
    pub fn adopt_engine() -> io::Result<()> {
        let job = Tree::new()?;
        // SAFETY: returns a pseudo handle that needs no closing.
        job.assign(unsafe { GetCurrentProcess() })?;
        // Held open for the rest of the process. The kernel closes it at exit.
        std::mem::forget(job);
        Ok(())
    }
}

#[cfg(unix)]
#[allow(unsafe_code)]
mod unix {
    use base::Result;
    use std::io;
    use tokio::process::Command;

    /// A process group led by the child.
    pub struct Tree(Option<libc::pid_t>);

    impl Tree {
        pub fn prepare(command: &mut Command) {
            command.process_group(0);
        }
        pub fn of(child: &tokio::process::Child) -> Result<Self> {
            Ok(Self(child.id().and_then(|id| id.try_into().ok()).filter(|id| *id > 1)))
        }
        pub fn ask(&self) {
            self.signal(libc::SIGTERM);
        }
        pub fn kill(&self) {
            self.signal(libc::SIGKILL);
        }
        fn signal(&self, signal: libc::c_int) {
            if let Some(group) = self.0 {
                // SAFETY: no memory is involved. A group that is gone is ESRCH.
                unsafe { libc::killpg(group, signal) };
            }
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            self.kill();
        }
    }

    /// Nothing to set up: agents exit when their stdin closes with the engine.
    pub fn adopt_engine() -> io::Result<()> {
        Ok(())
    }
}
