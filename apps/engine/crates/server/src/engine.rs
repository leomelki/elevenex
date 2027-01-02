//! Putting the engine together, and taking it apart.

use crate::{
    app::{App, Gates},
    config::Config,
    glue::{
        AppTools, BrowserTools, CheckoutFiles, Checkouts, Desktops, Editors, Lookers, MediaIn,
        Recorded, Talk, TasksForApps, TasksForBrowsers, Uploads, Watcher, tell_when_idle,
        until_unused,
    },
    listen::Door,
    lock::Lock,
    routes,
    start::{self, Starts},
    web::clients::Clients,
};
use apps::Apps;
use base::{Bus, Context, Kind, Life, Result};
use browser::Browsers;
use chat::Chat;
use files::{Artefacts, Attachments, Search, Staging, Watches};
use futures_util::future::join_all;
use git::Git;
use harness::Harness;
use proc::Environments;
use remote::Place;
use review::{Reviews, Turns};
use session::{Sessions, Workplace};
use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    pin::pin,
    sync::Arc,
    time::Duration,
};
use store::{Setting, Store};
use term::Terminals;
use work::{Hooks, Work};

/// Agents are given this long to save and exit. Closing has 5 seconds in all.
const AGENTS: Duration = Duration::from_millis(3000);
const CHANGES: Duration = Duration::from_millis(1000);
const REST: Duration = Duration::from_millis(500);
const SIGN_OF_LIFE: Duration = Duration::from_secs(5);
/// Starting again takes a moment, so there is little reason to stay. It is
/// longer than a connection that is about to come back needs.
const UNUSED: Duration = Duration::from_secs(10 * 60);

pub struct Engine {
    app: Arc<App>,
    life: Life,
    address: Option<SocketAddr>,
    /// How long an engine that belongs to nobody waits for somebody.
    unused: Option<Duration>,
    _lock: Lock,
}

impl Engine {
    /// Everything is ready to be used when this returns. What an earlier run was
    /// in the middle of continues in the background.
    pub async fn start(config: Config) -> Result<Self> {
        let lock = Lock::take(&config.data).await?;
        let door = Door::open(&config.listen).await?;
        let agents_door = match &config.listen {
            Place::Port(_) => None,
            // Their tools speak HTTP to an address.
            Place::Socket(_) | Place::Pipe(_) => Some(Door::open(&Place::Port(0)).await?),
        };
        let mcp = agents_door.as_ref().unwrap_or(&door).address();

        let life = Life::new();
        // Should anything below fail, nothing that was started stays behind.
        let failed = life.end_on_drop();
        let app = Arc::new(assemble(&config, &life, mcp).await?);
        let _ = failed.disarm();

        app.clean_up();
        let address = door.address();
        door.serve(app.clone());
        if let Some(door) = agents_door {
            door.serve_tools(app.clone());
        }
        tracing::info!(version = %app.version, ?address, "the engine is ready");
        Ok(Self { app, life, address, unused: config.engine.map(|_| UNUSED), _lock: lock })
    }

    /// `None` when it is reached over a private socket.
    pub fn address(&self) -> Option<SocketAddr> {
        self.address
    }

    /// Until somebody asked it to stop, or nobody needs it any more.
    pub async fn until_over(&self) {
        let Some(patience) = self.unused else { return self.app.stop.cancelled().await };
        tokio::select! {
            () = self.app.stop.cancelled() => {}
            () = until_unused(&self.app, patience) => {
                tracing::info!("nobody needs the engine");
            }
        }
    }

    /// Finish what is being changed, let agents save, and stop. Returns within
    /// 5 seconds; false if something had to be cut off.
    pub async fn close(self) -> bool {
        let app = &self.app;
        // Nobody new comes in; streams and waits end.
        app.life.token().cancel();
        let changes = app.changes.close(CHANGES).await;
        let (sessions, terminals, work, browsers, apps) = tokio::join!(
            app.sessions.close(AGENTS),
            tokio::time::timeout(AGENTS, app.terminals.shutdown()),
            app.work.close(AGENTS),
            app.browsers.close(AGENTS),
            app.apps.close(AGENTS),
        );
        let harnesses = join_all(app.harnesses.iter().map(|harness| harness.shutdown()));
        let harnesses = tokio::time::timeout(REST, harnesses).await;
        let connections = app.life.close(REST).await;
        let rest = self.life.close(REST).await;
        app.store.close().await;
        let clean = changes
            && sessions
            && terminals.is_ok()
            && work
            && browsers
            && apps
            && harnesses.is_ok()
            && connections
            && rest;
        tracing::info!(clean, "the engine has stopped");
        clean
    }
}

/// Without [`Engine::close`] nothing is waited for, but nothing goes on either.
impl Drop for Engine {
    fn drop(&mut self) {
        self.life.token().cancel();
    }
}

async fn assemble(config: &Config, life: &Life, mcp: Option<SocketAddr>) -> Result<App> {
    let data = config.data.as_path();
    let bus = Bus::new();
    let edge = life.child();
    let store = Store::open(&data.join("engine.db")).await?;
    let machine = machine_id(&store).await?;
    let environments = match &config.environment {
        Some(environment) => Environments::fixed(environment.clone()),
        None => Environments::new(),
    };
    let git = Git::new(environments.clone(), life.child());
    take_over(&store, &git, data).await?;
    let harnesses = match &config.agents {
        Some(agents) => agents.clone(),
        None => installed(life, &environments),
    };

    let work = Work::new(work::Options {
        store: store.clone(),
        bus: bus.clone(),
        life: life.clone(),
        git: git.clone(),
        data: data.to_owned(),
        limits: work::Limits::default(),
    });
    let environment = config.environment.clone().unwrap_or_else(proc::Environment::current);
    if let Some(places) = start::places(&environment) {
        work.look_in(places);
    }
    let uploads = canonical_folder(data.join("attachments")).await?;
    let staging = Staging::new(data.join("staging"));
    let attachments = Attachments::new(&uploads, staging.clone());
    let workplace: Arc<dyn Workplace> =
        Arc::new(Checkouts { work: work.clone(), store: store.clone(), uploads: uploads.clone() });
    let (turns, terminals) = tokio::try_join!(
        Turns::start(git.clone(), store.clone(), bus.clone(), life.child()),
        Terminals::open(store.clone(), bus.clone(), life, environments.clone(), data),
    )?;
    let sessions = Sessions::open(session::Options {
        store: store.clone(),
        bus: bus.clone(),
        life: life.clone(),
        harnesses: harnesses.clone(),
        workplace: workplace.clone(),
        observer: Some(Arc::new(turns.clone())),
        data: data.to_owned(),
        mcp_url: mcp.map(|address| format!("http://127.0.0.1:{}/api/mcp", address.port())),
        guidance: mcp::guidance(),
        limits: session::Limits { close: AGENTS, ..session::Limits::default() },
    })
    .await?;

    let checkout_files = Arc::new(CheckoutFiles(git.clone()));
    let watches = Watches::new(life, checkout_files.clone());
    let search = Search::new(life, checkout_files, watches.clone());
    let editors =
        Editors::new(&edge, &machine, work.clone(), git.clone(), watches.clone(), search.clone());
    let apps = Apps::open(apps::Options {
        store: store.clone(),
        bus: bus.clone(),
        life: life.clone(),
        environments: environments.clone(),
        world: Arc::new(TasksForApps(work.clone())),
        data: data.join("apps"),
        program: config.apps.clone(),
    })
    .await?;
    let browsers = Browsers::new(browser::Options {
        life: life.clone(),
        bus: bus.clone(),
        environments,
        world: Arc::new(TasksForBrowsers {
            work: work.clone(),
            sessions: sessions.clone(),
            terminals: terminals.clone(),
        }),
        data: data.join("browser"),
        program: config.browser.clone(),
        own_ports: mcp.map(|address| address.port()).into_iter().collect(),
        limits: browser::Limits::default(),
    });
    work.start(Hooks {
        resources: vec![
            Arc::new(sessions.clone()),
            Arc::new(terminals.clone()),
            Arc::new(browsers.clone()),
            Arc::new(apps.clone()),
            Arc::new(editors.clone()),
        ],
        conversations: Arc::new(Talk { sessions: sessions.clone(), work: work.clone() }),
        watcher: Some(Arc::new(Watcher { watches, life: life.child() })),
    });
    tell_when_idle(life, &bus, sessions.clone(), work.clone());

    let imported = import::Report::read(&store).await?;
    let earlier_uploads = imported.and_then(|report| report.earlier_uploads());
    let chat = Chat::new(chat::Options {
        sessions: sessions.clone(),
        bus: bus.clone(),
        life: life.clone(),
        harnesses: harnesses.clone(),
        workplace: workplace.clone(),
        changes: Arc::new(Recorded(turns)),
        media: Arc::new(MediaIn {
            sessions: sessions.clone(),
            workplace,
            attachments: attachments.clone(),
            pictures: pictures(),
            moved: earlier_uploads.clone().map(|before| (before, uploads.clone())),
        }),
        uploads: [Some(uploads), earlier_uploads].into_iter().flatten().collect(),
        limits: chat::Limits::default(),
    });
    let artefacts = Artefacts::new(data.join("artefacts"), store.clone(), bus.clone());

    let reviews = Reviews::new(git.clone(), life.child());
    let leads = crate::leads::Leads {
        coordination: Default::default(),
        store: store.clone(),
        bus: bus.clone(),
        life: life.child(),
        git: git.clone(),
        work: work.clone(),
        sessions: sessions.clone(),
        terminals: terminals.clone(),
        apps: apps.clone(),
        artefacts: artefacts.clone(),
    };
    leads.restore().await?;
    let starts = Starts::new(start::Options {
        store: store.clone(),
        bus: bus.clone(),
        life: edge.clone(),
        work: work.clone(),
        sessions: sessions.clone(),
        chat: chat.clone(),
        leads: leads.clone(),
        attachments: attachments.clone(),
        harnesses: harnesses.clone(),
    });
    starts.resume().await?;
    let tools = mcp::Tools::new(mcp::Options {
        life: life.child(),
        git: git.clone(),
        work: work.clone(),
        sessions: sessions.clone(),
        chat: chat.clone(),
        reviews: reviews.clone(),
        terminals: terminals.clone(),
        artefacts: artefacts.clone(),
        harnesses: harnesses.clone(),
        more: vec![
            Arc::new(leads.clone()),
            Arc::new(BrowserTools(browsers.clone())),
            Arc::new(AppTools {
                apps: apps.clone(),
                work: work.clone(),
                sessions: sessions.clone(),
                harnesses: harnesses.clone(),
            }),
        ],
    });

    Ok(App {
        version: config.version.clone(),
        engine: config.engine.as_ref().map(ToString::to_string),
        background: config.background,
        desktops: Desktops::default(),
        stop: life.token().child_token(),
        key: config.key.clone(),
        table: routes::table(),
        editors,
        gates: Gates::default(),
        clients: Clients::new(&edge),
        run: base::uuid(),
        bus,
        lookers: Lookers::new(&edge, work.clone()),
        life: edge,
        changes: life.child(),
        reviews,
        tools,
        leads,
        starts,
        git,
        staging,
        search,
        machine,
        store,
        harnesses,
        work,
        sessions,
        chat,
        terminals,
        browsers,
        apps,
        uploads: Uploads::new(life, attachments.clone()),
        attachments,
        artefacts,
    })
}

/// Copying what an earlier version kept can take minutes, and whoever started this
/// engine gives up on one that says nothing.
async fn take_over(store: &Store, git: &Git, data: &Path) -> Result<()> {
    let mut work = pin!(import::take_over(store, git, data));
    loop {
        tokio::select! {
            done = &mut work => return done,
            () = tokio::time::sleep(SIGN_OF_LIFE) => {
                tracing::info!("still taking over the data of the earlier version");
            }
        }
    }
}

/// In the order menus show them.
fn installed(life: &Life, environments: &Environments) -> Vec<Arc<dyn Harness>> {
    vec![
        Arc::new(claude::Claude::new(life, environments.clone(), None)),
        Arc::new(codex::Codex::new(life, environments.clone())),
        Arc::new(opencode::OpenCode::new(environments.clone(), life)),
        Arc::new(pi::Pi::new(environments.clone(), life)),
        Arc::new(antigravity::Antigravity::new(environments.clone(), life)),
    ]
}

/// Codex saves the pictures it makes here and mentions them by path.
fn pictures() -> Vec<PathBuf> {
    let environment = proc::Environment::current();
    let codex = match environment.get("CODEX_HOME") {
        Some(home) => Some(PathBuf::from(home)),
        None => environment.home().map(|home| home.join(".codex")),
    };
    codex.into_iter().map(|home| home.join("generated_images")).collect()
}

async fn canonical_folder(path: PathBuf) -> Result<PathBuf> {
    let failed = "The data directory cannot be used.";
    tokio::fs::create_dir_all(&path).await.context(Kind::Unavailable, failed)?;
    let folder = files::Root::open(path).await?;
    Ok(folder.path())
}

async fn machine_id(store: &Store) -> Result<String> {
    const KEY: &str = "machine";
    let known: String = store.setting(KEY).await?.value;
    if !known.is_empty() {
        return Ok(known);
    }
    let new = base::uuid();
    let id = new.clone();
    store.write(move |db| Setting::save(db, KEY, &new, Some(0))).await?;
    Ok(id)
}
