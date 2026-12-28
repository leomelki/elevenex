//! What the engine is told when it starts.
//!
//! Whoever starts it writes one line of JSON to its standard input:
//!
//! ```json
//! {"data": "/home/ada/.elevenex/engine", "key": "<64 hex digits>", "listen": {"port": 0}}
//! ```
//!
//! `node` may name a Node.js, or an Electron, for the browser host that is
//! delivered as `browser-host/` beside the engine. Without it one is looked for.
//! `app-host/` beside the engine has the helper of task apps.
//!
//! Not the environment and not arguments: every program of the same user can
//! read those of a running process, and an agent that has the key can approve
//! its own requests.

use base::{Context, Error, Kind, Result};
use harness::Harness;
use serde::Deserialize;
use std::{io::BufRead, path::PathBuf, sync::Arc};

const LINE: u64 = 64 * 1024;

#[derive(Clone)]
pub struct Config {
    /// Everything the engine keeps. One engine at a time may use it.
    pub data: PathBuf,
    pub listen: Listen,
    /// What the desktop proves itself with, however it is connected.
    pub key: Key,
    /// Go on when whoever started the engine closes its standard input.
    pub stay: bool,
    /// The commit this engine was built from, 40 lowercase hex digits.
    pub version: String,
    /// What runs browsers in the background, if this installation has it.
    pub browser: Option<browser::Program>,
    /// What runs and shows apps of tasks, if this installation has it.
    pub apps: Option<apps::Program>,
    /// `None` finds the agents installed on this machine.
    pub agents: Option<Vec<Arc<dyn Harness>>>,
    /// What children start with. `None` asks the user's login shell.
    pub environment: Option<proc::Environment>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Listen {
    /// On loopback. 0 takes any free one.
    Port(u16),
    /// A Unix socket in a directory only this user can enter.
    Socket(PathBuf),
    /// A named pipe on Windows. Both ends greet each other with the key.
    Pipe(String),
}

/// A 256-bit secret in lowercase hex. Never printed.
#[derive(Clone, PartialEq, Eq)]
pub struct Key(String);

impl std::fmt::Debug for Key {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Key(…)")
    }
}

/// Whether this can be one of our tokens: 64 lowercase hex digits.
pub(crate) fn is_token(text: &str) -> bool {
    text.len() == 64 && is_hex(text)
}
fn is_hex(text: &str) -> bool {
    text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Key {
    pub fn new(text: impl Into<String>) -> Option<Self> {
        let text = text.into();
        is_token(&text).then_some(Self(text))
    }
    pub(crate) fn bytes(&self) -> impl Iterator<Item = u8> {
        self.0.bytes()
    }
    /// Takes as long for a wrong key as for the right one.
    pub(crate) fn opens(&self, offered: &[u8]) -> bool {
        let own = self.0.as_bytes();
        own.len() == offered.len()
            && own.iter().zip(offered).fold(0, |differ, (a, b)| differ | (a ^ b)) == 0
    }
}

impl Config {
    /// Read the first line of `input` and nothing after it.
    pub fn read(input: impl BufRead) -> Result<Self> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Orders {
            data: PathBuf,
            key: String,
            listen: Listen,
            #[serde(default)]
            stay: bool,
            /// A program that is a Node.js: the desktop is one itself.
            node: Option<PathBuf>,
        }
        let mut line = String::new();
        input
            .take(LINE)
            .read_line(&mut line)
            .context(Kind::Invalid, "The engine could not read what it was told.")?;
        if line.trim().is_empty() {
            return Err(Error::invalid("The engine is started by the Elevenex app."));
        }
        // The line holds the key, and an error of the parser may quote it.
        let orders: Orders = serde_json::from_str(&line)
            .map_err(|_| Error::invalid("The engine did not understand what it was told."))?;
        if !orders.data.is_absolute() {
            return Err(Error::invalid("The data directory must be an absolute path."));
        }
        orders.listen.check()?;
        Ok(Self {
            data: orders.data,
            listen: orders.listen,
            key: Key::new(orders.key).ok_or_else(|| Error::invalid("The key is not valid."))?,
            stay: orders.stay,
            version: built_from(),
            browser: browser_host(orders.node),
            apps: app_host(),
            agents: None,
            environment: None,
        })
    }
}

/// It is delivered beside the engine, perhaps with a Node.js of its own.
fn browser_host(node: Option<PathBuf>) -> Option<browser::Program> {
    let folder = std::env::current_exe().ok()?.parent()?.join("browser-host");
    let script = folder.join("main.cjs");
    let own = folder.join(if cfg!(windows) { "node.exe" } else { "node" });
    let node = node.or_else(|| own.is_file().then_some(own));
    script.is_file().then_some(browser::Program { script, node, ffmpeg: None })
}

fn app_host() -> Option<apps::Program> {
    let beside = std::env::current_exe().ok()?.parent()?.to_owned();
    // The browser host brings one for the same purpose.
    let ffmpeg = beside.join("browser-host/node_modules/ffmpeg-static/ffmpeg");
    apps::Program::installed(&beside.join("app-host"), ffmpeg.is_file().then_some(ffmpeg))
}

/// Set by whoever builds an engine that is to be recognised later.
fn built_from() -> String {
    let commit = option_env!("ELEVENEX_ENGINE_SHA").filter(|sha| sha.len() == 40 && is_hex(sha));
    commit.map_or_else(|| "0".repeat(40), str::to_owned)
}

impl Listen {
    fn check(&self) -> Result<()> {
        let usable = match self {
            Self::Port(_) => true,
            // Longer ones do not fit into the kernel's address on some systems.
            Self::Socket(path) => cfg!(unix) && path.is_absolute() && path.as_os_str().len() <= 100,
            Self::Pipe(name) => {
                let id = name.strip_prefix(r"\\.\pipe\elevenex-engine-");
                cfg!(windows) && id.is_some_and(|id| id.len() == 32 && is_hex(id))
            }
        };
        usable.then_some(()).ok_or_else(|| Error::invalid("The engine cannot listen there."))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn read(change: Value) -> Result<Config> {
        let mut orders = json!({
            "data": std::env::temp_dir(), "key": "ab".repeat(32), "listen": { "port": 0 },
        });
        orders.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        Config::read(format!("{orders}\nwhat follows is somebody else's\n").as_bytes())
    }

    #[test]
    fn understands_what_the_desktop_says() {
        let config = read(json!({})).unwrap();
        assert_eq!(config.listen, Listen::Port(0));
        assert!(!config.stay);
        assert!(config.key.opens("ab".repeat(32).as_bytes()));
        assert!(!config.key.opens("cd".repeat(32).as_bytes()));
        assert!(!format!("{:?}", config.key).contains("abab"));
    }

    #[test]
    fn refuses_what_would_be_misunderstood() {
        for bad in [
            json!({ "data": "relative/data" }),
            json!({ "key": "short" }),
            json!({ "listen": { "port": 70000 } }),
            json!({ "listen": { "socket": "relative.sock" } }),
            json!({ "listen": { "pipe": r"\\.\pipe\else" } }),
            json!({ "unknown": true }),
        ] {
            let error = read(bad.clone()).err().unwrap_or_else(|| panic!("{bad}"));
            assert!(!format!("{error:?}").contains("abab"), "{error:?}");
        }
        assert!(Config::read(&b""[..]).is_err());
    }
}
