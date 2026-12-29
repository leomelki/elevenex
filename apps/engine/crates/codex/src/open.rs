//! Starting, resuming and forking conversations.

use crate::{
    catalog::{self, Catalogs},
    history,
    inbox::Inbox,
    link::{CallError, Hook},
    live::Live,
    memory::Memory,
    policy::{Mode, Own, Wanted},
    server::{Lease, Server},
    stream::Stream,
    translate,
    wire::{Entry, ItemKind, Opened, Page, ThreadItem, ThreadReply, Turn, lenient},
};
use base::{Error, Life, Result};
use harness::{Cut, Events, Fork, Launch, ManagedAccess, Saved, Settings};
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::sync::oneshot;

/// Loading a long conversation takes Codex a while, and so do its hooks.
const OPEN_LIMIT: Duration = Duration::from_secs(90);
/// Models have a smaller window by default. Codex caps this at what each can.
const WINDOW: u64 = 1_000_000;
/// The engine's own tools can wait for other agents.
const TOOL_LIMIT_SECS: u32 = 660;

pub async fn start(
    server: &Server,
    life: &Life,
    catalogs: &Arc<Catalogs>,
    mut launch: Launch,
    events: Events,
    managed: Option<ManagedAccess>,
) -> Result<Arc<Live>> {
    if managed == Some(ManagedAccess::Synthesis) {
        // Previously permitted projects must not leak into a later question.
        launch.saved = None;
        launch.mcp = None;
    }
    let mode = launch.permission_mode.as_deref().map_or(Ok(Mode::default()), Mode::parse)?;
    directory(&launch.cwd).await?;
    let lease = server.lease().await?;
    let mut defaults = catalog::defaults(&lease, &launch.cwd).await?;
    if defaults.model.is_none() {
        defaults.model = catalogs.models(server, false).await?.default_model.clone();
    }
    let mut wanted = Wanted {
        cwd: launch.cwd.clone(),
        managed,
        extra_dirs: launch.extra_dirs.clone(),
        selection: launch.selection.clone(),
        mode,
        plan: managed.is_none() && launch.plan,
        defaults,
        own: None,
    };
    let mut params = wanted.thread();
    params["config"] = config(&wanted, &launch);
    params["developerInstructions"] = launch.instructions.clone().into();
    wanted.managed_config(&mut params, &launch)?;

    let mut memory = Memory::read(launch.saved.as_ref().and_then(|saved| saved.state.as_ref()));
    if memory.managed && managed.is_none() {
        return Err(
            Error::forbidden("This conversation is managed by Inbox.").code("managed-session")
        );
    }
    let (inbox, messages) = Inbox::new();
    let resumed = match &launch.saved {
        Some(saved) => resume(&lease, life, saved, &memory, &params, &inbox).await?,
        None => None,
    };
    let opened = match resumed {
        Some(opened) => opened,
        None => {
            memory = Memory { fresh: true, ..Memory::default() };
            open(&lease, life, "thread/start", params, &inbox).await?
        }
    };

    if managed.is_some() {
        memory.managed = true;
        // The MCP inventory can be slow. Aborting startup during that check
        // must retire the adopted thread just as a refusal would.
        let mut checking =
            Checking { lease: &lease, life, inbox: &inbox, thread: Some(&opened.thread.id) };
        wanted.verify(&opened, &launch, &lease).await?;
        checking.thread = None;
    }
    let settings = differences(&wanted, &opened);
    if wanted.selection.model.is_none() {
        wanted.own = Some(Own { model: opened.model, effort: opened.reasoning_effort });
    }
    let refresh = (lease.clone(), catalogs.clone());
    life.spawn(async move { refresh.1.account().refresh(&refresh.0).await });
    let plan = catalogs.account().plan();
    let live = Live::new(opened.thread.id, lease, inbox, life.clone(), catalogs.clone(), wanted);
    let live = Arc::new(live);
    let stream = Stream::new(live.clone(), events, memory);
    life.spawn_graceful(stream.run(settings, messages, plan));
    Ok(live)
}

struct Checking<'a> {
    lease: &'a Lease,
    life: &'a Life,
    inbox: &'a Inbox,
    thread: Option<&'a str>,
}

impl Drop for Checking<'_> {
    fn drop(&mut self) {
        let Some(thread) = self.thread else { return };
        self.lease.unroute(self.inbox);
        let lease = self.lease.clone();
        let params = json!({ "threadId": thread });
        self.life.spawn_graceful(async move {
            let _ = lease.call::<Value>("thread/unsubscribe", params).await;
        });
    }
}

pub async fn directory(cwd: &Path) -> Result<()> {
    if tokio::fs::metadata(cwd).await.is_ok_and(|about| about.is_dir()) {
        return Ok(());
    }
    Err(Error::not_found("The working directory no longer exists.").code("missing-directory"))
}

/// What applies to this conversation alone. It travels over the pipe, so the
/// tool server's token is in no file, no command line and no environment that
/// a command of another conversation in the same process could read.
fn config(wanted: &Wanted, launch: &Launch) -> Value {
    let mut config = json!({
        // Closing a conversation then really ends it. Otherwise Codex keeps it
        // for half an hour, and ignores what a later resume asks for.
        "thread_unload_delay_secs": 0,
    });
    if wanted.defaults.model_context_window.is_none() {
        config["model_context_window"] = WINDOW.into();
    }
    if let Some(effort) = &wanted.selection.effort {
        config["model_reasoning_effort"] = effort.as_str().into();
    }
    if let Some(mcp) = &launch.mcp {
        config["mcp_servers.elevenex"] = json!({
            "url": mcp.url,
            "http_headers": { "Authorization": format!("Bearer {}", mcp.token) },
            "tool_timeout_sec": TOOL_LIMIT_SECS,
            // The engine decides itself what an agent may do with its tools.
            "default_tools_approval_mode": "approve",
        });
    }
    config
}

/// `None` when there was nothing to resume yet.
async fn resume(
    lease: &Lease,
    life: &Life,
    saved: &Saved,
    memory: &Memory,
    params: &Value,
    inbox: &Inbox,
) -> Result<Option<Opened>> {
    let mut params = params.clone();
    params["threadId"] = saved.native_id.as_str().into();
    params["excludeTurns"] = true.into();
    let error = match open(lease, life, "thread/resume", params, inbox).await {
        Ok(opened) => return Ok(Some(opened)),
        Err(error) => error,
    };
    lease.unroute(inbox);
    match history::is_missing(&error) {
        true if memory.fresh => Ok(None),
        true => Err(history::missing().source_error(error)),
        false => Err(error),
    }
}

/// Dropping this future closes the thread again, whenever it has opened.
async fn open(
    lease: &Lease,
    life: &Life,
    method: &'static str,
    params: Value,
    inbox: &Inbox,
) -> Result<Opened> {
    let reservation = params["threadId"].as_str().map(|id| lease.reserve(id)).transpose()?;
    let (done, opened) = oneshot::channel::<Result<Opened, CallError>>();
    let (lease, inbox) = (lease.clone(), inbox.clone());
    life.spawn(async move {
        let hook = Hook::Adopt(inbox.clone());
        let reply = lease.call_with::<Opened>(method, params, hook, OPEN_LIMIT).await;
        drop(reservation);
        if let Err(Ok(unwanted)) = done.send(reply) {
            lease.unroute(&inbox);
            let params = json!({ "threadId": unwanted.thread.id });
            let _ = lease.call::<Value>("thread/unsubscribe", params).await;
        }
    });
    let stopping = || Error::unavailable("The engine is shutting down.");
    Ok(opened.await.map_err(|_| stopping())??)
}

/// What the person sees when they left the choice to Codex.
fn differences(wanted: &Wanted, opened: &Opened) -> Settings {
    let selection = &wanted.selection;
    let model = Some(&opened.model) != selection.model.as_ref();
    let effort = selection.effort.is_none() && opened.reasoning_effort.is_some();
    Settings {
        model: model.then(|| Some(opened.model.clone())),
        effort: effort.then(|| opened.reasoning_effort.clone()),
        ..Settings::default()
    }
}

/// Copy a conversation up to the edge of a turn. Returns once the copy is on
/// disk and holds exactly what was asked for.
pub async fn fork(server: &Server, fork: Fork) -> Result<Saved> {
    directory(&fork.cwd).await?;
    let lease = server.lease().await?;
    let from = &fork.from.native_id;
    let quiet = catalog::defaults(&lease, &fork.cwd).await?.quiet();
    let mut params = json!({
        "threadId": from,
        "cwd": fork.cwd,
        "excludeTurns": true,
        "config": quiet,
    });
    let unknown = || Error::invalid("This message cannot be used to split the conversation.");
    let turn_of =
        |id: &str| translate::split_id(id).map(|(turn, item)| (turn.to_owned(), item.to_owned()));
    // The last turn the copy must have. `None` in the outer option: any.
    let last = match &fork.cut {
        Cut::End => None,
        Cut::After(id) => {
            let (turn, _) = turn_of(id).ok_or_else(unknown)?;
            params["lastTurnId"] = turn.as_str().into();
            Some(Some(turn))
        }
        Cut::Before(id) => {
            let (turn, item) = turn_of(id).ok_or_else(unknown)?;
            if !begins_turn(&lease, from, &turn, &item).await? {
                let joined = "Only the message that started a turn can be edited.";
                return Err(Error::invalid(joined).code("not-editable"));
            }
            params["beforeTurnId"] = turn.as_str().into();
            Some(before(&lease, from, &turn).await?)
        }
    };
    let copy: ThreadReply = lease
        .call_with("thread/fork", params, Hook::None, OPEN_LIMIT)
        .await
        .map_err(Error::from)?;
    let copy = copy.thread;
    // Closed first: what is left after that is what was saved.
    let closed = json!({ "threadId": copy.id });
    lease.call::<Value>("thread/unsubscribe", closed).await?;
    let saved = match &copy.path {
        Some(path) => tokio::fs::metadata(path).await.is_ok_and(|about| about.len() > 0),
        None => false,
    };
    let kept = newest_turn(&lease, &copy.id).await?;
    if !saved || last.is_some_and(|last| last != kept) {
        let _ = lease.call::<Value>("thread/delete", json!({ "threadId": copy.id })).await;
        let failed = "Codex did not copy the conversation as asked. The original is unchanged.";
        return Err(Error::internal(failed).code("fork-incomplete"));
    }
    let mut memory = Memory::read(fork.from.state.as_ref());
    memory.fresh = false;
    Ok(Saved { native_id: copy.id, state: memory.state(), cwd: fork.cwd })
}

async fn begins_turn(lease: &Lease, thread: &str, turn: &str, item: &str) -> Result<bool> {
    let params = json!({ "threadId": thread, "turnId": turn, "limit": 10 });
    let page: Page<Entry> = lease.call("thread/items/list", params).await?;
    let items = page.data.iter().filter_map(|entry| lenient::<ThreadItem>(&entry.item));
    let first = items.into_iter().find(|item| !translate::is_housekeeping(item.kind));
    Ok(first.is_some_and(|first| first.kind == ItemKind::UserMessage && first.id == item))
}

/// The turn before this one, if there is one.
async fn before(lease: &Lease, thread: &str, turn: &str) -> Result<Option<String>> {
    let mut cursor: Option<String> = None;
    let mut found = false;
    loop {
        let params = json!({ "threadId": thread, "limit": 100, "cursor": cursor,
            "sortDirection": "desc", "itemsView": "notLoaded" });
        let page: Page<Turn> = lease.call("thread/turns/list", params).await?;
        for one in page.data {
            if found {
                return Ok(Some(one.id));
            }
            found = one.id == turn;
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            let gone = || Error::not_found("This message is no longer in the conversation.");
            return if found { Ok(None) } else { Err(gone()) };
        }
    }
}

async fn newest_turn(lease: &Lease, thread: &str) -> Result<Option<String>> {
    let params = json!({ "threadId": thread, "limit": 1, "sortDirection": "desc",
        "itemsView": "notLoaded" });
    let page: Page<Turn> = lease.call("thread/turns/list", params).await?;
    Ok(page.data.into_iter().next().map(|turn| turn.id))
}
