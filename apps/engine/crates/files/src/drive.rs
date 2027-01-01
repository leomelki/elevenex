//! Disks of other computers.

use std::path::Path;

/// Whether a path is on another computer. Looking there can take half a minute
/// to fail, so nothing that searches by itself should. Asks the system, not
/// the other computer.
pub fn is_remote(path: &Path) -> bool {
    remote(path)
}

#[cfg(windows)]
fn remote(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = path.components().next() else { return false };
    match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => is_remote_drive(letter),
        // `\\server\share`, which is also how Windows reaches into WSL.
        _ => true,
    }
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn is_remote_drive(letter: u8) -> bool {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    const REMOTE: u32 = 4;
    let root = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
    // SAFETY: the text ends with a zero and lives until the call returns.
    (unsafe { GetDriveTypeW(root.as_ptr()) }) == REMOTE
}

/// The list of what is mounted where can be read without touching any of it.
#[cfg(target_os = "linux")]
fn remote(path: &Path) -> bool {
    let mounts = std::fs::read_to_string("/proc/self/mounts").unwrap_or_default();
    is_on_share(&mounts, path)
}

/// Each line has the device, the folder and the kind of one mount.
#[cfg(any(target_os = "linux", test))]
fn is_on_share(mounts: &str, path: &Path) -> bool {
    const SHARES: &[&str] =
        &["nfs", "nfs4", "cifs", "smb3", "smbfs", "9p", "afs", "ceph", "fuse.sshfs", "fuse.rclone"];
    let mounts = mounts.lines().filter_map(|line| {
        let mut parts = line.split(' ').skip(1);
        let folder = parts.next()?.replace("\\040", " ");
        path.starts_with(&folder).then_some((folder.len(), parts.next()?))
    });
    // The innermost one, and of several at one place the last.
    mounts.max_by_key(|(length, _)| *length).is_some_and(|(_, kind)| SHARES.contains(&kind))
}

/// Everything besides the system's own disk is here.
#[cfg(not(any(windows, target_os = "linux")))]
fn remote(path: &Path) -> bool {
    ["/Volumes", "/net"].iter().any(|place| path.starts_with(place))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_local_disk_is_not_remote() {
        assert!(!is_remote(&std::env::temp_dir()));
        assert!(!is_remote(Path::new("relative")));
        if cfg!(windows) {
            assert!(is_remote(Path::new(r"\\server\share\x")));
        }
    }

    #[test]
    fn a_share_is_told_by_the_innermost_mount() {
        let mounts = "/dev/sda1 / ext4 rw 0 0\nhost:/x /home/me/far\\040away nfs4 rw 0 0\n\
                      /dev/sdb1 /home/me/far\\040away/near ext4 rw 0 0\n";
        let far = |path: &str| is_on_share(mounts, Path::new(path));
        assert!(far("/home/me/far away/code"));
        assert!(!far("/home/me/far away/near/code") && !far("/home/me/code") && !far("/"));
    }
}
