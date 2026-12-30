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
//!
//! An engine that other computers use is told nothing. It finds what it needs in
//! the folder it was installed in, see `remote::Home`.

use base::{Context, Error, Kind, Result};
use harness::Harness;
use remote::{Home, Key, Place, Version, is_hex, is_token};
use serde::Deserialize;
use std::{io::BufRead, path::PathBuf, sync::Arc};

const LINE: u64 = 64 * 1024;

#[derive(Clone)]
pub struct Config {
    /// Everything the engine keeps. One engine at a time may use it.
    pub data: PathBuf,
    pub listen: Place,
    /// What the desktop proves itself with, however it is connected.
    pub key: Key,
    /// The commit this engine was built from, 40 lowercase hex digits.
    pub version: String,
    /// Which engine of its home this is, if other computers use it. Such an
    /// engine belongs to nobody and stops when it is not used any more.
    pub engine: Option<Version>,
    /// On Windows: it was started while nobody was signed in.
    pub background: bool,
    /// What runs browsers in the background, if this installation has it.
    pub browser: Option<browser::Program>,
    /// What runs and shows apps of tasks, if this installation has it.
    pub apps: Option<apps::Program>,
    /// `None` finds the agents installed on this machine.
    pub agents: Option<Vec<Arc<dyn Harness>>>,
    /// What children start with. `None` asks the user's login shell.
    pub environment: Option<proc::Environment>,
}

impl Config {
    /// Read the first line of `input` and nothing after it.
    pub fn read(input: impl BufRead) -> Result<Self> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Orders {
            data: PathBuf,
            key: String,
            listen: Place,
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
        check(&orders.listen)?;
        Ok(Self {
            data: orders.data,
            listen: orders.listen,
            key: Key::new(orders.key).ok_or_else(|| Error::invalid("The key is not valid."))?,
            version: built_from(),
            engine: None,
            background: false,
            browser: browser_host(orders.node, None),
            apps: app_host(),
            agents: None,
            environment: None,
        })
    }

    /// For the engine of a home.
    pub fn of(home: &Home, engine: Version, background: bool) -> Result<Self> {
        let key = home.prepare()?;
        Ok(Self {
            data: home.data(),
            listen: home.place(&key)?,
            key,
            version: built_from(),
            engine: Some(engine),
            background,
            browser: browser_host(None, published_browser_host()),
            apps: app_host(),
            agents: None,
            environment: None,
        })
    }
}

/// It is delivered beside the engine. A server gets it when it is needed, with
/// all that it runs on.
fn browser_host(
    node: Option<PathBuf>,
    source: Option<browser::Source>,
) -> Option<browser::Program> {
    let folder = std::env::current_exe().ok()?.parent()?.join("browser-host");
    let script = folder.join("main.cjs");
    let is_there = script.is_file() || source.is_some();
    let runtime = source.as_ref().and_then(|_| browser::runtime::published());
    let helper = std::env::current_exe().ok();
    is_there.then_some(browser::Program { script, node, ffmpeg: None, source, runtime, helper })
}

/// See [`browser::try_out`].
///
/// # Errors
/// What an agent would be told.
pub async fn try_browser(data: PathBuf) -> Result<String> {
    let program = browser_host(None, published_browser_host());
    Box::pin(browser::try_out(program, data)).await
}

/// The browser host that was published with this engine: `<url> <digest>`.
fn published_browser_host() -> Option<browser::Source> {
    let (url, digest) = option_env!("ELEVENEX_BROWSER_HOST")?.split_once(' ')?;
    let source = browser::Source { url: url.to_owned(), digest: digest.to_owned() };
    is_token(digest).then_some(source)
}

fn app_host() -> Option<apps::Program> {
    let beside = std::env::current_exe().ok()?.parent()?.to_owned();
    // The browser host brings one for the same purpose.
    let ffmpeg = beside.join("browser-host/node_modules/ffmpeg-static/ffmpeg");
    let ffmpeg = ffmpeg.is_file().then_some(ffmpeg);
    let folder = beside.join("app-host");
    #[cfg(target_os = "linux")]
    if !folder.exists()
        && let Err(error) = apps::Program::unpack(&folder)
    {
        tracing::warn!(%error, "apps cannot be shown on this machine");
    }
    apps::Program::installed(&folder, ffmpeg)
}

/// Set by whoever builds an engine that is to be recognised later.
pub fn built_from() -> String {
    let commit = option_env!("ELEVENEX_ENGINE_SHA").filter(|sha| sha.len() == 40 && is_hex(sha));
    commit.map_or_else(|| "0".repeat(40), str::to_owned)
}

/// When that commit was made, in seconds.
pub fn built_at() -> u64 {
    option_env!("ELEVENEX_ENGINE_BUILT").and_then(|at| at.parse().ok()).unwrap_or(1)
}

fn check(place: &Place) -> Result<()> {
    let usable = match place {
        Place::Port(_) => true,
        // Longer ones do not fit into the kernel's address on some systems.
        Place::Socket(path) => cfg!(unix) && path.is_absolute() && path.as_os_str().len() <= 100,
        Place::Pipe(name) => {
            let id = name.strip_prefix(r"\\.\pipe\elevenex-engine-");
            cfg!(windows) && id.is_some_and(|id| id.len() == 32 && is_hex(id))
        }
    };
    usable.then_some(()).ok_or_else(|| Error::invalid("The engine cannot listen there."))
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
        assert_eq!(config.listen, Place::Port(0));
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
