//! What a desktop may reach through this machine.
//!
//! `engine` is the engine, `local 127.0.0.1:3000` a server of a task, and
//! `web example.com:443` a public website for the desktop's own browser, which
//! then sees the web from here. A page must not reach this machine or its
//! network by a name that leads there, so every address behind it is checked and
//! exactly those are used.

use base::{Error, Result};
use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    time::Duration,
};
use tokio::net::TcpStream;

#[derive(Debug, PartialEq, Eq)]
pub enum Target {
    Engine,
    Local(SocketAddr),
    Web(String, u16),
}

/// Long enough to try an address that does not answer before the next.
const EACH: Duration = Duration::from_secs(3);

impl Target {
    pub fn parse(text: &str) -> Result<Self> {
        let target = match text.split_once(' ') {
            None if text == "engine" => Some(Self::Engine),
            Some(("local", address)) => address
                .parse()
                .ok()
                .filter(|to: &SocketAddr| to.ip().is_loopback())
                .map(Self::Local),
            Some(("web", place)) => place.rsplit_once(':').and_then(|(host, port)| {
                let host = host.trim_start_matches('[').trim_end_matches(']');
                let port = port.parse().ok().filter(|port| *port != 0)?;
                (!host.is_empty() && host.len() <= 253).then(|| Self::Web(host.to_owned(), port))
            }),
            _ => None,
        };
        target.ok_or_else(|| Error::invalid("This cannot be reached from here."))
    }
}

pub async fn local(address: SocketAddr) -> Result<TcpStream> {
    connect(address).await
}

pub async fn web(host: &str, port: u16) -> Result<TcpStream> {
    let addresses = match host.parse::<IpAddr>() {
        Ok(address) => vec![SocketAddr::new(address, port)],
        Err(_) => tokio::net::lookup_host((host, port)).await?.take(16).collect(),
    };
    if addresses.is_empty() || !addresses.iter().all(|address| is_public(address.ip())) {
        return Err(Error::forbidden("This is not a public address.").code("private-address"));
    }
    let mut failed = None;
    for address in addresses {
        match tokio::time::timeout(EACH, connect(address)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(error)) => failed = Some(error),
            Err(_) => {}
        }
    }
    Err(failed.unwrap_or_else(|| Error::timeout("The website does not answer.")))
}

async fn connect(address: SocketAddr) -> Result<TcpStream> {
    let stream = TcpStream::connect(address).await?;
    stream.set_nodelay(true)?;
    Ok(stream)
}

/// Whether the address belongs to the internet and not to some network of its own.
pub fn is_public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_public_v4(address),
        IpAddr::V6(address) => is_public_v6(address),
    }
}

fn is_public_v4(address: Ipv4Addr) -> bool {
    !matches!(
        address.octets(),
        [0 | 10 | 127 | 224.., ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 168, ..]
            | [192, 0, 0 | 2, _]
            | [192, 88, 99, _]
            | [198, 18 | 19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
    )
}

fn is_public_v6(address: Ipv6Addr) -> bool {
    if let Some(inner) = address.to_ipv4_mapped() {
        return is_public_v4(inner);
    }
    // Only what was given out, without documentation, Teredo and 6to4, which
    // hides an IPv4 address.
    match address.segments() {
        [0x2001, 0 | 0x0db8, ..] | [0x2002 | 0x3fff, ..] => false,
        [first, ..] => (0x2000..=0x3fff).contains(&first),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn understands_what_desktops_name() {
        assert_eq!(Target::parse("engine").unwrap(), Target::Engine);
        let local = Target::parse("local [::1]:3000").unwrap();
        assert_eq!(local, Target::Local("[::1]:3000".parse().unwrap()));
        let web = Target::parse("web example.com:443").unwrap();
        assert_eq!(web, Target::Web("example.com".into(), 443));
        assert_eq!(Target::parse("web [2606::1]:80").unwrap(), Target::Web("2606::1".into(), 80));
        for bad in ["", "engine ", "local 10.0.0.1:80", "local x:80", "web a", "web a:0", "web :1"]
        {
            assert!(Target::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn knows_the_internet() {
        for public in ["1.1.1.1", "172.32.0.1", "192.0.1.1", "2606:4700::1111", "::ffff:8.8.8.8"] {
            assert!(is_public(public.parse().unwrap()), "{public}");
        }
        for private in [
            "0.0.0.0",
            "10.1.2.3",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.168.1.1",
            "192.0.2.1",
            "198.18.0.1",
            "203.0.113.9",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fe80::1",
            "fd00::1",
            "ff02::1",
            "2001:db8::1",
            "2001::1",
            "2002::1",
            "3fff::1",
            "::ffff:127.0.0.1",
            "64:ff9b::7f00:1",
        ] {
            assert!(!is_public(private.parse().unwrap()), "{private}");
        }
    }

    #[tokio::test]
    async fn no_page_reaches_this_machine_by_a_name() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        for host in ["localhost", "127.0.0.1", "::ffff:127.0.0.1"] {
            assert!(web(host, port).await.unwrap_err().has_code("private-address"), "{host}");
        }
        local(listener.local_addr().unwrap()).await.unwrap();
    }
}
