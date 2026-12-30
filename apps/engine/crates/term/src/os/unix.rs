use super::{Listener, reachable};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    io::{self, Read},
    net::Ipv4Addr,
    os::{fd::AsRawFd, unix::net::UnixStream},
    time::{Duration, Instant},
};

#[cfg(any(target_os = "linux", test))]
use std::net::{IpAddr, Ipv6Addr};

/// The session a shell leads and everything that descends from it. Interactive
/// shells give each job a process group of its own, so one group is not enough.
pub struct Tree {
    leader: i32,
    /// Who was told to leave, and when they had started. Some lead a session of
    /// their own, and nothing ties them to us once their parent is gone.
    told: Mutex<HashMap<i32, u64>>,
}

struct Process {
    pid: i32,
    parent: i32,
    /// Session on Linux, process group elsewhere.
    leader: i32,
    /// Larger means later.
    started: u64,
    /// Dead, and only waiting for its parent to notice.
    zombie: bool,
}

impl Tree {
    pub fn of(child: &dyn portable_pty::Child) -> io::Result<Self> {
        let pid = child.process_id().and_then(|pid| i32::try_from(pid).ok());
        match pid {
            Some(leader @ 2..) => Ok(Self { leader, told: Mutex::default() }),
            _ => Err(io::Error::other("the terminal's process has no id")),
        }
    }

    /// What closing a terminal window means to the programs inside.
    pub fn hang_up(&self) {
        let members = self.members().unwrap_or_else(|error| {
            tracing::warn!(%error, "could not list a terminal's processes");
            Vec::new()
        });
        self.told.lock().extend(members.iter().map(|process| (process.pid, process.started)));
        signal(&members, libc::SIGHUP);
    }

    /// End everything and wait until it is gone. False if something is left
    /// after `limit`, such as a program that runs as somebody else.
    pub fn kill(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        loop {
            // Again and again: one of them may just have started another.
            match self.members() {
                Ok(members) if members.is_empty() => return true,
                Ok(members) => signal(&members, libc::SIGKILL),
                Err(error) => {
                    tracing::warn!(%error, "could not list a terminal's processes");
                    return false;
                }
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn members(&self) -> io::Result<Vec<Process>> {
        let all = processes()?;
        let told = self.told.lock().clone();
        let ours = |process: &Process| {
            // `ps` only knows seconds, rounded differently each time.
            let same = |started: &u64| started.abs_diff(process.started) <= 1;
            process.leader == self.leader || told.get(&process.pid).is_some_and(same)
        };
        let mut members: Vec<usize> = (0..all.len()).filter(|at| ours(&all[*at])).collect();
        let mut children: HashMap<i32, Vec<usize>> = HashMap::new();
        for (at, process) in all.iter().enumerate() {
            children.entry(process.parent).or_default().push(at);
        }
        let mut seen: HashSet<usize> = members.iter().copied().collect();
        let mut next = 0;
        while let Some(parent) = members.get(next).map(|at| &all[*at]) {
            next += 1;
            for child in children.get(&parent.pid).into_iter().flatten() {
                // An id can be reused: nobody is older than their parent.
                if all[*child].started >= parent.started && seen.insert(*child) {
                    members.push(*child);
                }
            }
        }
        let alive = |(at, process): &(usize, Process)| seen.contains(at) && !process.zombie;
        Ok(all.into_iter().enumerate().filter(alive).map(|(_, process)| process).collect())
    }

    /// Blocking: reads the process table.
    pub fn listeners(&self) -> io::Result<Vec<Listener>> {
        let members = self.members()?;
        listeners(&members.iter().map(|process| process.pid).collect::<Vec<_>>())
    }
}

#[allow(unsafe_code)]
fn signal(members: &[Process], signal: i32) {
    for process in members {
        // SAFETY: no memory is involved. Whoever left already is ESRCH.
        unsafe { libc::kill(process.pid, signal) };
    }
}

/// The terminal's output. It ends when the last program closes the terminal,
/// or once the other end of `stop` is dropped and nothing more has come for a
/// moment: a program that left our session may keep the terminal open forever.
pub fn reader(
    master: &dyn portable_pty::MasterPty,
    stop: UnixStream,
) -> io::Result<Box<dyn Read + Send>> {
    let output = master.try_clone_reader().map_err(io::Error::other)?;
    // Elsewhere the system takes the terminal away when its first program ends.
    if !cfg!(target_os = "linux") {
        return Ok(output);
    }
    let shared = master.as_raw_fd().ok_or_else(|| io::Error::other("no terminal descriptor"))?;
    let master = duplicate(shared)?;
    Ok(Box::new(Reader { output, master, stop, until: None }))
}

struct Reader {
    output: Box<dyn Read + Send>,
    /// The same terminal, to wait for.
    master: std::fs::File,
    stop: UnixStream,
    /// Set once we were told to stop.
    until: Option<Instant>,
}

impl Read for Reader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        /// Output passes through the kernel's queues within this time.
        const MOMENT: Duration = Duration::from_millis(50);
        const AT_MOST: Duration = Duration::from_secs(1);
        loop {
            let (output, stop) = match self.until {
                None => wait(&self.master, Some(&self.stop), None)?,
                Some(until) if Instant::now() >= until => return Ok(0),
                Some(_) => wait(&self.master, None, Some(MOMENT))?,
            };
            if output {
                return self.output.read(buffer);
            }
            if !stop {
                return Ok(0);
            }
            self.until = Some(Instant::now() + AT_MOST);
        }
    }
}

#[allow(unsafe_code)]
fn duplicate(descriptor: i32) -> io::Result<std::fs::File> {
    use std::os::fd::BorrowedFd;
    // SAFETY: the caller's terminal keeps the descriptor open meanwhile.
    let borrowed = unsafe { BorrowedFd::borrow_raw(descriptor) };
    Ok(borrowed.try_clone_to_owned()?.into())
}

/// Wait until one of them can be read or has ended, and say which.
#[allow(unsafe_code)]
fn wait(
    first: &impl AsRawFd,
    second: Option<&UnixStream>,
    limit: Option<Duration>,
) -> io::Result<(bool, bool)> {
    let entry = |fd| libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
    // A negative descriptor is ignored.
    let mut both = [entry(first.as_raw_fd()), entry(second.map_or(-1, AsRawFd::as_raw_fd))];
    let limit = limit.map_or(-1, |limit| limit.as_millis() as i32);
    loop {
        // SAFETY: the pointer and count describe `both`.
        let found = unsafe { libc::poll(both.as_mut_ptr(), both.len() as libc::nfds_t, limit) };
        if found >= 0 {
            return Ok((both[0].revents != 0, both[1].revents != 0));
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

/// `/proc/<pid>/stat`. The name in parentheses may itself contain anything.
#[cfg(any(target_os = "linux", test))]
fn parse_stat(text: &str) -> Option<Process> {
    let pid = text.split(' ').next()?.parse().ok()?;
    let fields: Vec<&str> = text[text.rfind(')')? + 1..].split_whitespace().collect();
    Some(Process {
        pid,
        parent: fields.get(1)?.parse().ok()?,
        leader: fields.get(3)?.parse().ok()?,
        started: fields.get(19)?.parse().ok()?,
        zombie: matches!(*fields.first()?, "Z" | "X"),
    })
}

#[cfg(target_os = "linux")]
fn processes() -> io::Result<Vec<Process>> {
    let mut all = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        let entry = entry?;
        if entry.file_name().as_encoded_bytes().first().is_some_and(u8::is_ascii_digit) {
            // It may be gone by now.
            let stat = std::fs::read(entry.path().join("stat")).unwrap_or_default();
            all.extend(parse_stat(&String::from_utf8_lossy(&stat)));
        }
    }
    Ok(all)
}

/// One line of `/proc/net/tcp` or `tcp6` for a listening socket: where it is
/// bound and its inode.
#[cfg(any(target_os = "linux", test))]
fn parse_socket(line: &str) -> Option<(IpAddr, u16, &str)> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    const LISTEN: &str = "0A";
    if *fields.get(3)? != LISTEN {
        return None;
    }
    let (address, port) = fields.get(1)?.split_once(':')?;
    // Groups of eight digits, each a word in the machine's byte order.
    let mut bytes = Vec::with_capacity(16);
    for at in (0..address.len()).step_by(8) {
        let word = u32::from_str_radix(address.get(at..at + 8)?, 16).ok()?;
        bytes.extend_from_slice(&word.to_ne_bytes());
    }
    let address = match <[u8; 4]>::try_from(bytes.as_slice()) {
        Ok(v4) => IpAddr::from(Ipv4Addr::from(v4)),
        Err(_) => Ipv6Addr::from(<[u8; 16]>::try_from(bytes).ok()?).into(),
    };
    Some((address, u16::from_str_radix(port, 16).ok()?, fields.get(9)?))
}

#[cfg(target_os = "linux")]
fn listeners(pids: &[i32]) -> io::Result<Vec<Listener>> {
    let v4 = std::fs::read_to_string("/proc/net/tcp")?;
    // Absent when IPv6 is disabled.
    let v6 = std::fs::read_to_string("/proc/net/tcp6").unwrap_or_default();
    let sockets: HashMap<&str, (IpAddr, u16)> = v4
        .lines()
        .chain(v6.lines())
        .filter_map(parse_socket)
        .filter_map(|(bound, port, inode)| Some((inode, (reachable(bound)?, port))))
        .collect();
    if sockets.is_empty() {
        return Ok(Vec::new());
    }
    let mut found = Vec::new();
    for pid in pids {
        // Gone, or running as somebody else: then the port is not ours to show.
        let Ok(files) = std::fs::read_dir(format!("/proc/{pid}/fd")) else { continue };
        for file in files.flatten() {
            let Ok(target) = std::fs::read_link(file.path()) else { continue };
            let inode = target.to_str().and_then(|target| {
                target.strip_prefix("socket:[").and_then(|rest| rest.strip_suffix(']'))
            });
            if let Some((address, port)) = inode.and_then(|inode| sockets.get(inode)) {
                found.push(Listener { port: *port, address: *address, pid: *pid as u32 });
            }
        }
    }
    Ok(found)
}

#[cfg(not(target_os = "linux"))]
fn output(program: &str, arguments: &[&str]) -> io::Result<String> {
    let output = std::process::Command::new(program)
        .args(arguments)
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .stdin(std::process::Stdio::null())
        .output()?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(not(target_os = "linux"))]
fn processes() -> io::Result<Vec<Process>> {
    let now = base::Millis::now().seconds().unsigned_abs();
    Ok(output("/bin/ps", &["-axo", "pid=,ppid=,pgid=,etime=,stat="])?
        .lines()
        .filter_map(|line| parse_ps(line, now))
        .collect())
}

/// `ps -o pid=,ppid=,pgid=,etime=,stat=`.
#[cfg(any(not(target_os = "linux"), test))]
fn parse_ps(line: &str, now: u64) -> Option<Process> {
    let mut fields = line.split_whitespace();
    let mut number = || fields.next()?.parse().ok();
    let (pid, parent, leader) = (number()?, number()?, number()?);
    // `[[days-]hours:]minutes:seconds` since it started.
    let (days, clock) = match fields.next()? {
        elapsed if elapsed.contains('-') => elapsed.split_once('-')?,
        elapsed => ("0", elapsed),
    };
    let seconds =
        clock.split(':').try_fold(0u64, |sum, part| Some(sum * 60 + part.parse::<u64>().ok()?))?;
    let age = days.parse::<u64>().ok()? * 86400 + seconds;
    let zombie = fields.next()?.starts_with('Z');
    Some(Process { pid, parent, leader, started: now.saturating_sub(age), zombie })
}

#[cfg(not(target_os = "linux"))]
fn listeners(pids: &[i32]) -> io::Result<Vec<Listener>> {
    if pids.is_empty() {
        return Ok(Vec::new());
    }
    let list = pids.iter().map(ToString::to_string).collect::<Vec<_>>().join(",");
    // `-a` combines the filters. Without it, any one of them is enough.
    let arguments = ["-nP", "-a", "-p", &list, "-iTCP", "-sTCP:LISTEN", "-F", "pn"];
    Ok(parse_lsof(&output("/usr/sbin/lsof", &arguments)?))
}

/// `lsof -F pn`: a line `p<pid>` followed by lines `n<address>:<port>`.
#[cfg(any(not(target_os = "linux"), test))]
fn parse_lsof(text: &str) -> Vec<Listener> {
    let mut pid = None;
    let mut found = Vec::new();
    for line in text.lines() {
        if let Some(id) = line.strip_prefix('p') {
            pid = id.parse().ok();
        } else if let Some((host, port)) = line.strip_prefix('n').and_then(|at| at.rsplit_once(':'))
        {
            let host = host.trim_matches(['[', ']']);
            let bound =
                if host == "*" { Some(Ipv4Addr::UNSPECIFIED.into()) } else { host.parse().ok() };
            if let (Some(pid), Some(address), Ok(port)) =
                (pid, bound.and_then(reachable), port.parse())
            {
                found.push(Listener { port, address, pid });
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_process_table() {
        const STAT: &str = "42 (a ) (b) S 7 40 39 0 -1 4 1 0 0 0 0 0 0 0 20 0 1 0 9876 1 2";
        let process = parse_stat(STAT).unwrap();
        assert_eq!(
            (process.pid, process.parent, process.leader, process.started),
            (42, 7, 39, 9876)
        );
        assert!(!process.zombie && parse_stat(&STAT.replace(" S ", " Z ")).unwrap().zombie);
        let old = parse_ps("  42     7    42 1-02:03:04 Ss+", 1_000_000).unwrap();
        let new = parse_ps("43 42 42 00:07 Z", 1_000_000).unwrap();
        assert!(new.zombie && !old.zombie);
        assert_eq!((old.pid, old.parent, new.leader), (42, 7, 42));
        assert_eq!((old.started, new.started), (1_000_000 - 93_784, 1_000_000 - 7));
        assert!(parse_ps("PID PPID", 0).is_none());
    }

    #[test]
    fn reads_listening_sockets() {
        let line = |address: &str, state: &str| {
            format!(
                "   0: {address} 00000000:0000 {state} 00000000:00000000 00:00000000 00000000  1000        0 5555 1 0"
            )
        };
        if cfg!(target_endian = "little") {
            let text = line("0100007F:1F90", "0A");
            assert_eq!(parse_socket(&text), Some((Ipv4Addr::LOCALHOST.into(), 8080, "5555")));
            let text = line("00000000000000000000000001000000:0050", "0A");
            assert_eq!(parse_socket(&text), Some((Ipv6Addr::LOCALHOST.into(), 80, "5555")));
        }
        assert_eq!(parse_socket(&line("0100007F:1F90", "01")), None);
        let found =
            parse_lsof("p12\nf3\nn*:3000\nn[::1]:3001\nn192.168.1.4:9\np13\nn127.0.0.1:80\n");
        assert_eq!(
            found.iter().map(|at| (at.pid, at.port)).collect::<Vec<_>>(),
            [(12, 3000), (12, 3001), (13, 80)]
        );
        assert_eq!(found[1].address, IpAddr::from(Ipv6Addr::LOCALHOST));
    }
}
