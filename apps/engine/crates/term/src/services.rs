//! What a terminal serves: the ports its programs listen on.
//!
//! The operating system says which ports there are. What was printed only adds
//! the protocol and path to a port that really is one of ours.

use crate::{Act, Csi, Parser, os::Listener};
use serde::Serialize;
use std::net::IpAddr;

/// Ports to show of one terminal.
const MOST: usize = 16;
/// An address printed in two pieces is found if it is no longer than this.
pub const OVERLAP: usize = 2048;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    #[default]
    Http,
    Https,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    pub port: u16,
    /// A loopback address that reaches it.
    pub host: IpAddr,
    pub protocol: Protocol,
    /// Only ever a path: no query, and never another host.
    pub path: String,
    #[serde(skip)]
    pid: u32,
}

/// The first one is what the terminal is mainly about.
#[derive(Default)]
pub struct Services(Vec<Service>);

impl Services {
    pub fn all(&self) -> &[Service] {
        &self.0
    }
    pub fn clear(&mut self) {
        self.0.clear();
    }

    /// Replace the ports. `output` is what was printed since the last time.
    pub fn update(&mut self, mut listeners: Vec<Listener>, output: &[u8]) {
        // One entry per port, IPv4 before IPv6.
        listeners.sort_unstable();
        listeners.dedup_by_key(|listener| listener.port);
        let old = std::mem::take(&mut self.0);
        let mut services: Vec<Service> = listeners
            .into_iter()
            .map(|Listener { port, address, pid }| {
                let same = old.iter().find(|service| (service.port, service.pid) == (port, pid));
                Service {
                    port,
                    host: address,
                    protocol: same.map(|same| same.protocol).unwrap_or_default(),
                    path: same.map_or_else(|| "/".into(), |same| same.path.clone()),
                    pid,
                }
            })
            .collect();
        // Keep the order they had, so that the main one stays.
        let rank = |service: &Service| {
            old.iter().position(|old| old.port == service.port).unwrap_or(usize::MAX)
        };
        services.sort_by_key(rank);
        for (port, protocol, path) in addresses(&plain(output)) {
            if let Some(at) = services.iter().position(|service| service.port == port) {
                services[at].protocol = protocol;
                services[at].path = path;
                // What was announced last is what the person looks for.
                services[..=at].rotate_right(1);
            }
        }
        services.truncate(MOST);
        self.0 = services;
    }
}

/// Printed addresses of this machine: port, protocol and path, in order.
fn addresses(text: &str) -> Vec<(u16, Protocol, String)> {
    let mut found = Vec::new();
    for (at, separator) in text.match_indices("://") {
        let before = &text[..at];
        let protocol = if before.ends_with("https") {
            Protocol::Https
        } else if before.ends_with("http") {
            Protocol::Http
        } else {
            continue;
        };
        let rest = &text[at + separator.len()..];
        let local = ["localhost:", "127.0.0.1:", "0.0.0.0:", "[::1]:", "[::]:"];
        let Some(rest) = local.iter().find_map(|host| rest.strip_prefix(host)) else { continue };
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        // The rest of the number may still be on its way.
        let (Ok(port), false) = (rest[..digits].parse(), digits == rest.len()) else { continue };
        let ends = |c: char| c.is_whitespace() || c.is_control() || "<>\"'`\\?#".contains(c);
        let path = rest[digits..].split(ends).next().unwrap_or_default();
        let safe = path.starts_with('/')
            && !path.starts_with("//")
            && path.is_ascii()
            && path.len() <= OVERLAP;
        found.push((port, protocol, if safe { path.into() } else { "/".into() }));
    }
    found
}

/// Text without colours and other sequences, which tools put inside addresses.
fn plain(output: &[u8]) -> String {
    struct Text(String);
    impl Act for Text {
        fn text(&mut self, run: &[u8], _: u64) {
            self.0.push_str(std::str::from_utf8(run).unwrap_or_default());
        }
        fn print(&mut self, c: char, _: u64) {
            self.0.push(c);
        }
        fn control(&mut self, _: u8, _: u64) {
            self.0.push(' ');
        }
        fn csi(&mut self, csi: &Csi, _: u64) {
            // Anything but a change of colour may jump elsewhere.
            if csi.last != b'm' {
                self.0.push(' ');
            }
        }
        fn escape(&mut self, _: u8, _: u8, _: u64) {}
        fn osc(&mut self, _: &[u8], _: u64) {}
        fn dcs(&mut self, _: &[u8], _: &[u8], _: u64) {}
    }
    let mut text = Text(String::new());
    Parser::default().feed(output, &mut text);
    text.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    fn v4(port: u16, pid: u32) -> Listener {
        Listener { port, address: Ipv4Addr::LOCALHOST.into(), pid }
    }
    fn shown(services: &Services) -> Vec<(u16, String)> {
        services.all().iter().map(|at| (at.port, format!("{:?}{}", at.protocol, at.path))).collect()
    }

    #[test]
    fn output_only_describes_ports_that_exist() {
        let mut services = Services::default();
        let v6 = Listener { port: 3000, address: Ipv6Addr::LOCALHOST.into(), pid: 1 };
        // Vite prints the port in bold, in the middle of the address.
        let output = b"ready on \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/app/?x=1\x1b[39m\r\nhttp://localhost:9999/\r\n";
        services.update(vec![v6, v4(3000, 1), v4(5173, 2)], output);
        assert_eq!(shown(&services), [(5173, "Http/app/".into()), (3000, "Http/".into())]);
        assert_eq!(services.all()[1].host, IpAddr::from(Ipv4Addr::LOCALHOST));
        // The next look finds nothing new printed.
        services.update(vec![v4(3000, 1), v4(5173, 2)], b"");
        assert_eq!(shown(&services), [(5173, "Http/app/".into()), (3000, "Http/".into())]);
        // Another program took over the port.
        services.update(vec![v4(5173, 7)], b"");
        assert_eq!(shown(&services), [(5173, "Http/".into())]);
        services.update(vec![], b"http://localhost:5173/ ");
        assert_eq!(shown(&services), []);
    }

    #[test]
    fn an_address_cannot_lead_elsewhere() {
        for (text, expected) in [
            ("https://127.0.0.1:8443/a/b ", Some("Https/a/b")),
            ("http://[::1]:8443\n", Some("Http/")),
            ("http://localhost:8443//evil.example/ ", Some("Http/")),
            ("http://localhost:8443/a\\b ", Some("Http/a")),
            ("http://localhost:844", None),
            ("http://evil.example:8443/ ", None),
            ("ftp://localhost:8443/ ", None),
            ("http://localhost:99999/ ", None),
        ] {
            let found = addresses(text);
            let found = found.first().map(|(_, protocol, path)| format!("{protocol:?}{path}"));
            assert_eq!(found.as_deref(), expected, "{text}");
        }
    }

    #[test]
    fn shows_a_bounded_number_with_the_announced_one_first() {
        let mut services = Services::default();
        services.update((1000..1100).map(|port| v4(port, 1)).collect(), b"http://0.0.0.0:1099/ ");
        assert_eq!((services.all().len(), services.all()[0].port), (MOST, 1099));
    }
}
