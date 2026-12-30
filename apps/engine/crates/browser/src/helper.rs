//! What the host asks of the engine on Linux, as `browser-helper`: starting Chromium
//! where its libraries are missing or its own sandbox is not allowed.
//!
//! Chromium keeps pages away from the machine with user namespaces. Root may not
//! run it like that, Ubuntu forbids them to programs it does not know, and most
//! containers forbid them to all. Turning its sandbox off would then give a page
//! that breaks out everything the user has. So the process that all pages come
//! from starts through here, and takes these from itself before it is Chromium:
//!
//! - files: nothing but the program and libraries can be read, nothing written
//! - the network, and other programs through sockets
//! - other processes: looking into them, and from Linux 6.12 on ending them
//! - the capabilities of root
//!
//! What pages need they get from the browser's main process, as always. None of
//! it needs an administrator, and nothing gives it back.

use landlock::{
    ABI, Access, AccessFs, AccessNet, RestrictionStatus, Ruleset, RulesetAttr, RulesetCreatedAttr,
    RulesetStatus, Scope, path_beneath_rules,
};
use seccompiler::{BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition};
use seccompiler::{SeccompFilter, SeccompRule};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::OpenOptions,
    io::{self, Read, Seek, SeekFrom, Write},
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
};

/// `browser-helper <what> …`. Returns only if it failed, or after `loader`.
///
/// # Errors
/// If this machine does not allow it.
pub fn main(what: &str, arguments: &[OsString]) -> io::Result<()> {
    let program = arguments.first().ok_or(io::ErrorKind::InvalidInput)?;
    let rest = &arguments[1..];
    match (what, rest) {
        ("loader", [loader]) => return set_loader(Path::new(program), Path::new(loader)),
        // In the words of Chromium, which the host knows.
        ("person", _) => become_a_person()
            .map_err(|error| io::Error::other(format!("No usable sandbox! {error}")))?,
        ("page", _) => confine(Path::new(program), rest.iter().any(|flag| flag == GRAPHICS))?,
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    }
    Err(Command::new(program).args(rest).exec())
}

/// Of the libraries in this folder.
pub(crate) fn loader(libraries: &Path) -> PathBuf {
    let name =
        if cfg!(target_arch = "x86_64") { "ld-linux-x86-64.so.2" } else { "ld-linux-aarch64.so.1" };
    libraries.join(name)
}

/// Make a program start with this loader instead of the system's. Its name is
/// written behind the program, and the entry that points to the old one is moved.
pub(crate) fn set_loader(program: &Path, loader: &Path) -> io::Result<()> {
    let mut file = OpenOptions::new().read(true).write(true).open(program)?;
    let mut head = [0; 64];
    file.read_exact(&mut head)?;
    if !head.starts_with(b"\x7fELF\x02\x01") {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let short = |at: usize| u64::from(u16::from_le_bytes([head[at], head[at + 1]]));
    let table = u64::from_le_bytes(std::array::from_fn(|at| head[32 + at]));
    for index in 0..short(56) {
        let entry = table + index * short(54);
        let mut kind = [0; 4];
        file.seek(SeekFrom::Start(entry))?;
        file.read_exact(&mut kind)?;
        if u32::from_le_bytes(kind) != libc::PT_INTERP {
            continue;
        }
        let mut name = loader.as_os_str().as_encoded_bytes().to_vec();
        name.push(0);
        let end = file.seek(SeekFrom::End(0))?;
        file.write_all(&name)?;
        file.seek(SeekFrom::Start(entry + 8))?;
        file.write_all(&end.to_le_bytes())?;
        file.seek(SeekFrom::Start(entry + 32))?;
        return file.write_all(&(name.len() as u64).to_le_bytes());
    }
    Err(io::ErrorKind::InvalidData.into())
}

/// Chromium refuses its sandbox to root. In a user namespace of its own, root is
/// anybody.
fn become_a_person() -> io::Result<()> {
    // SAFETY: these take and return numbers.
    let (user, group) = unsafe { (libc::geteuid(), libc::getegid()) };
    // SAFETY: there is one thread, and it goes on in the new namespace.
    if unsafe { libc::unshare(libc::CLONE_NEWUSER) } != 0 {
        return Err(io::Error::last_os_error());
    }
    std::fs::write("/proc/self/setgroups", "deny")?;
    std::fs::write("/proc/self/uid_map", format!("1000 {user} 1"))?;
    std::fs::write("/proc/self/gid_map", format!("1000 {group} 1"))
}

/// Chromium has two processes that others come from. This one is not for pages but
/// for what draws them, which has to know the hardware.
const GRAPHICS: &str = "--no-zygote-sandbox";

fn confine(program: &Path, graphics: bool) -> io::Result<()> {
    let own = std::env::var_os("LD_LIBRARY_PATH").map(PathBuf::from);
    let system = [
        // Programs and libraries.
        "/lib",
        "/lib64",
        "/usr/lib",
        "/usr/lib64",
        "/etc/ld.so.cache",
        "/nix/store",
        "/gnu/store",
        // What Chromium looks up before it has pages: the processor, the time zone,
        // and itself. That is this process, and none of those that come from it.
        "/proc/cpuinfo",
        "/proc/meminfo",
        "/sys/devices/system/cpu",
        "/etc/localtime",
        "/usr/share/zoneinfo",
        "/proc/self",
    ];
    let readable = system.into_iter().map(PathBuf::from).chain(own);
    let readable = readable.chain(program.parent().map(Path::to_owned));
    let (hardware, devices): (&[&str], &[&str]) = if graphics {
        (
            &["/sys", "/usr/share", "/etc/vulkan", "/etc/glvnd", "/etc/drirc", "/etc/OpenCL"],
            &[
                "/dev/dri",
                "/dev/nvidiactl",
                "/dev/nvidia0",
                "/dev/nvidia-modeset",
                "/dev/nvidia-uvm",
            ],
        )
    } else {
        (&[], &[])
    };
    let newest = ABI::V6;
    let confined = || -> Result<RestrictionStatus, landlock::RulesetError> {
        Ruleset::default()
            .handle_access(AccessFs::from_all(newest))?
            .handle_access(AccessNet::from_all(newest))?
            .scope(Scope::from_all(newest))?
            .create()?
            .add_rules(path_beneath_rules(readable, AccessFs::from_read(newest)))?
            .add_rules(path_beneath_rules(hardware, AccessFs::from_read(newest)))?
            .add_rules(path_beneath_rules(
                devices,
                AccessFs::from_file(newest) | AccessFs::ReadDir,
            ))?
            // Their names, to count its own threads. Not what they do.
            .add_rules(path_beneath_rules(["/proc"], AccessFs::ReadDir))?
            .add_rules(path_beneath_rules(
                ["/dev/null", "/dev/urandom"],
                AccessFs::ReadFile | AccessFs::WriteFile,
            ))?
            .restrict_self()
    };
    drop_capabilities()?;
    if confined().map_err(io::Error::other)?.ruleset == RulesetStatus::NotEnforced {
        return Err(io::Error::other("this Linux cannot keep pages away from files"));
    }
    for filter in filters().map_err(io::Error::other)? {
        seccompiler::apply_filter(&filter).map_err(io::Error::other)?;
    }
    Ok(())
}

/// Root without them is somebody who owns many files, and those are out of reach.
fn drop_capabilities() -> io::Result<()> {
    #[repr(C)]
    struct Head {
        version: u32,
        process: i32,
    }
    let (head, none) = (Head { version: 0x2008_0522, process: 0 }, [0_u32; 6]);
    // SAFETY: both are as version 3 of this call wants them, and it only reads them.
    let done = unsafe { libc::syscall(libc::SYS_capset, &raw const head, none.as_ptr()) };
    if done == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// What pages never ask the system for.
fn filters() -> Result<Vec<BpfProgram>, seccompiler::BackendError> {
    let never = [
        libc::SYS_socket,
        libc::SYS_connect,
        libc::SYS_bind,
        libc::SYS_listen,
        libc::SYS_accept,
        libc::SYS_accept4,
        libc::SYS_ptrace,
        libc::SYS_process_vm_readv,
        libc::SYS_process_vm_writev,
        libc::SYS_kcmp,
        libc::SYS_pidfd_open,
        libc::SYS_pidfd_getfd,
        libc::SYS_pidfd_send_signal,
        libc::SYS_unshare,
        libc::SYS_setns,
        libc::SYS_mount,
        libc::SYS_umount2,
        libc::SYS_pivot_root,
        libc::SYS_chroot,
        libc::SYS_open_tree,
        libc::SYS_move_mount,
        libc::SYS_fsopen,
        libc::SYS_fsconfig,
        libc::SYS_fsmount,
        libc::SYS_fspick,
        libc::SYS_mount_setattr,
        libc::SYS_keyctl,
        libc::SYS_add_key,
        libc::SYS_request_key,
        libc::SYS_bpf,
        libc::SYS_perf_event_open,
        libc::SYS_userfaultfd,
        libc::SYS_io_uring_setup,
        libc::SYS_io_uring_enter,
        libc::SYS_io_uring_register,
        libc::SYS_init_module,
        libc::SYS_finit_module,
        libc::SYS_delete_module,
        libc::SYS_kexec_load,
        libc::SYS_reboot,
        libc::SYS_swapon,
        libc::SYS_swapoff,
        libc::SYS_open_by_handle_at,
        libc::SYS_name_to_handle_at,
        libc::SYS_quotactl,
        libc::SYS_acct,
        libc::SYS_personality,
    ];
    let mut denied: BTreeMap<i64, Vec<SeccompRule>> =
        never.into_iter().map(|call| (call, vec![])).collect();
    // New namespaces have more of the kernel to attack.
    const NAMESPACES: u64 = 0x7e02_0000;
    let spaces = (17..32).filter(|bit| NAMESPACES >> bit & 1 == 1).map(|bit| {
        let bit = 1 << bit;
        SeccompRule::new(vec![SeccompCondition::new(
            0,
            SeccompCmpArgLen::Qword,
            SeccompCmpOp::MaskedEq(bit),
            bit,
        )?])
    });
    denied.insert(libc::SYS_clone, spaces.collect::<Result<_, _>>()?);
    #[cfg(target_arch = "x86_64")]
    {
        // The same calls and a few more under the numbers of another ABI.
        const X32: i64 = 0x4000_0000;
        let again: Vec<i64> = denied.keys().copied().chain(512..548).collect();
        denied.extend(again.into_iter().map(|call| (call | X32, vec![])));
    }
    let arch = std::env::consts::ARCH.try_into()?;
    let filter = |rules, error: i32| {
        SeccompFilter::new(
            rules,
            SeccompAction::Allow,
            SeccompAction::Errno(error.unsigned_abs()),
            arch,
        )?
        .try_into()
    };
    // Its flags are out of sight. Told that it does not exist, everybody uses `clone`.
    let unknown = BTreeMap::from([(libc::SYS_clone3, vec![])]);
    Ok(vec![filter(denied, libc::EPERM)?, filter(unknown, libc::ENOSYS)?])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    /// What a page that broke out would try.
    #[test]
    fn a_confined_process_reaches_nothing() {
        let folder = testkit::folder().unwrap();
        let secret = folder.path().join("secret");
        std::fs::write(&secret, "x").unwrap();
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = server.local_addr().unwrap();
        let own = std::env::current_exe().unwrap();
        // For this thread only, and it ends with the test.
        std::thread::spawn(move || {
            confine(&own, false).unwrap();
            assert!(File::open(&own).is_ok(), "the program itself");
            for path in [&*secret, Path::new("/etc/passwd"), Path::new("/proc/1/cmdline")] {
                assert!(std::fs::read(path).is_err(), "{path:?}");
            }
            assert!(std::fs::write(secret.with_extension("new"), "x").is_err());
            assert!(std::net::TcpStream::connect(address).is_err());
            assert!(std::os::unix::net::UnixDatagram::unbound().is_err());
            assert!(Command::new("/bin/sh").arg("-c").arg("true").status().is_err());
        })
        .join()
        .unwrap();
    }
}
