//! What a terminal started: ending it, and which ports it listens on.
//!
//! `proc::Tree` does the first half for pipes, but only takes a Tokio child.
//! Once it takes a handle, the job object here can go.

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{Tree, allow_interrupts, windows_build};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::{Tree, reader};

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// A TCP port that a process of the terminal listens on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Listener {
    pub port: u16,
    /// Where to connect to on this machine. IPv4 sorts first.
    pub address: IpAddr,
    pub pid: u32,
}

/// The address to reach a listener at, if it accepts local connections.
fn reachable(bound: IpAddr) -> Option<IpAddr> {
    match bound {
        IpAddr::V4(ip) if ip.is_unspecified() => Some(Ipv4Addr::LOCALHOST.into()),
        IpAddr::V4(ip) => ip.is_loopback().then_some(bound),
        IpAddr::V6(ip) if ip.is_unspecified() => Some(Ipv6Addr::LOCALHOST.into()),
        IpAddr::V6(ip) if ip.is_loopback() => Some(bound),
        IpAddr::V6(ip) => ip.to_ipv4_mapped().and_then(|ip| reachable(ip.into())),
    }
}
