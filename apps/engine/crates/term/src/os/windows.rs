#![allow(unsafe_code)]

use super::{Listener, reachable};
use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
    ptr::null,
    time::{Duration, Instant},
};
use windows_sys::{
    Wdk::System::SystemServices::RtlGetVersion,
    Win32::{
        NetworkManagement::IpHelper::{GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER},
        System::{
            Console::SetConsoleCtrlHandler,
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicProcessIdList,
                JobObjectExtendedLimitInformation, QueryInformationJobObject,
                SetInformationJobObject, TerminateJobObject,
            },
            SystemInformation::OSVERSIONINFOW,
            Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
        },
    },
};

/// Processes and listeners beyond this many are not looked at.
const MOST: usize = 4096;

/// A job object holding the shell and everything it starts. Closing it ends
/// them all, also those that left the console.
pub struct Tree(OwnedHandle);

impl Tree {
    /// The process may have started another one before we got here. Closing the
    /// pseudo console reaches that one too.
    pub fn of(child: &dyn portable_pty::Child) -> io::Result<Self> {
        // SAFETY: null attributes and name are documented as valid.
        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: we just received the handle and nobody else owns it.
        let tree = Self(unsafe { OwnedHandle::from_raw_handle(handle.cast()) });
        // SAFETY: plain data for which all zeroes means "no limits".
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the pointer and size describe `limits`, which outlives the call.
        let set = unsafe {
            SetInformationJobObject(
                tree.0.as_raw_handle().cast(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            )
        };
        if set == 0 {
            return Err(io::Error::last_os_error());
        }
        if let Some(process) = child.as_raw_handle() {
            tree.assign(process);
        }
        Ok(tree)
    }
    fn assign(&self, process: RawHandle) {
        // SAFETY: both handles are open for the duration of the call.
        if unsafe { AssignProcessToJobObject(self.0.as_raw_handle().cast(), process.cast()) } == 0 {
            // It has already exited.
            tracing::debug!(error = %io::Error::last_os_error(), "terminal left early");
        }
    }

    /// End everything and wait until it is gone, so that nothing holds on to a
    /// file or directory any more. False if something is left after `limit`.
    pub fn kill(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        loop {
            let members = match self.processes() {
                Ok(members) if members.is_empty() => return true,
                Ok(members) => members,
                Err(error) => {
                    tracing::warn!(%error, "could not list a terminal's processes");
                    return false;
                }
            };
            let members: Vec<OwnedHandle> = members.into_iter().filter_map(open).collect();
            // SAFETY: the handle is open. Failure means the job is empty.
            unsafe { TerminateJobObject(self.0.as_raw_handle().cast(), 1) };
            for member in members {
                let left = deadline.saturating_duration_since(Instant::now()).as_millis() as u32;
                // SAFETY: the handle is open for the duration of the call.
                unsafe { WaitForSingleObject(member.as_raw_handle().cast(), left) };
            }
            if Instant::now() >= deadline {
                return self.processes().is_ok_and(|left| left.is_empty());
            }
            // The list may lag behind by a moment.
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn processes(&self) -> io::Result<Vec<u32>> {
        // Two 32-bit counts, then the ids as pointer-sized numbers.
        let mut list = vec![0usize; MOST + 1];
        // SAFETY: the pointer and size describe `list`.
        let read = unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle().cast(),
                JobObjectBasicProcessIdList,
                list.as_mut_ptr().cast(),
                size_of_val(list.as_slice()) as u32,
                std::ptr::null_mut(),
            )
        };
        if read == 0 {
            return Err(io::Error::last_os_error());
        }
        let count = list[0] >> 32;
        Ok(list.iter().skip(1).take(count).map(|id| *id as u32).collect())
    }

    /// Blocking, but only two or three system calls.
    pub fn listeners(&self) -> io::Result<Vec<Listener>> {
        let ours = self.processes()?;
        let mut found = Vec::new();
        for (family, width) in [(AF_INET, 6), (AF_INET6, 14)] {
            let table = tcp_table(family)?;
            let rows = table.first().map_or(0, |count| *count as usize);
            for row in table.get(1..).unwrap_or_default().chunks_exact(width).take(rows) {
                let pid = row[width - 1];
                let (bound, port): (IpAddr, _) = if family == AF_INET {
                    (Ipv4Addr::from(row[1].to_ne_bytes()).into(), row[2])
                } else {
                    let mut address = [0; 16];
                    for (part, word) in address.as_chunks_mut::<4>().0.iter_mut().zip(row) {
                        *part = word.to_ne_bytes();
                    }
                    (Ipv6Addr::from(address).into(), row[5])
                };
                if let Some(address) = reachable(bound).filter(|_| ours.contains(&pid)) {
                    found.push(Listener { port: u16::from_be(port as u16), address, pid });
                }
            }
        }
        Ok(found)
    }
}

/// A handle to wait for the end of a process. `None` once it is gone.
fn open(pid: u32) -> Option<OwnedHandle> {
    // SAFETY: no memory is involved.
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    // SAFETY: we just received the handle and nobody else owns it.
    (!handle.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(handle.cast()) })
}

/// The build number of Windows itself. The better known calls answer with
/// whatever version the program says it was made for.
pub fn windows_build() -> Option<u32> {
    // SAFETY: plain data for which all zeroes is valid.
    let mut version: OSVERSIONINFOW = unsafe { std::mem::zeroed() };
    version.dwOSVersionInfoSize = size_of_val(&version) as u32;
    // SAFETY: the structure outlives the call and says how large it is.
    let status = unsafe { RtlGetVersion(&raw mut version) };
    (status == 0).then_some(version.dwBuildNumber)
}

/// Let programs started from now on be interrupted with Ctrl-C.
///
/// A process that leads its own group, as ours often does, ignores Ctrl-C, and
/// everything it starts inherits that.
pub fn allow_interrupts() {
    // SAFETY: a null handler only changes the inherited "ignore" flag.
    unsafe { SetConsoleCtrlHandler(None, 0) };
}

const AF_INET: u32 = 2;
const AF_INET6: u32 = 23;

/// The listening sockets as 32-bit words: a count, then fixed-size rows.
fn tcp_table(family: u32) -> io::Result<Vec<u32>> {
    let mut table = vec![0u32; 1024];
    // The table can grow between two calls, so ask again a few times.
    for _ in 0..4 {
        let mut size = size_of_val(table.as_slice()) as u32;
        // SAFETY: the pointer and size describe `table`, which is aligned for
        // rows made of 32-bit fields.
        let status = unsafe {
            GetExtendedTcpTable(
                table.as_mut_ptr().cast(),
                &raw mut size,
                0,
                family,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
        match status {
            0 => return Ok(table),
            ERROR_INSUFFICIENT_BUFFER => table = vec![0; size as usize / 4 + 256],
            error => return Err(io::Error::from_raw_os_error(error as i32)),
        }
    }
    Err(io::Error::other("the table of listening sockets kept growing"))
}
