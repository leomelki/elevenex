//! Keeps one feed up to date.
//!
//! Two sources make up a transcript: the live tail and the agent's saved
//! history. The tail is followed change by change. History is read when a feed
//! starts, when the tail no longer reaches back to where we were, after a turn,
//! so that the tail can let go of what is saved, and when a reader opens the
//! conversation. As `session` asks for, the tail is always read first.

use super::{Feed, Refresh, Setting, Status, model::Running};
use crate::{
    changes::TurnChanges,
    command::is_delivery_id,
    context::Context,
    state::{self, Agents, Family, Inputs, Progress, Signal},
};
use base::{Error, Result, SessionId, Topic, digest_hex};
use harness::{Body, Harness, Saved, Timeline};
use rustc_hash::FxHashMap;
use serde_json::value::to_raw_value;
use session::{Change, Entry, Live, Phase, Presets, Read, Snapshot};
use std::{
    path::Path,
    sync::{Arc, atomic::Ordering},
};
use tokio::{
    sync::{mpsc, watch},
    task::{JoinError, JoinSet},
    time::{Instant, sleep_until},
};

/// Reports of the agent's runtime are looked for in so many of the last items.
const SIGNALS: usize = 512;

struct Keeper {
    context: Arc<Context>,
    feed: Arc<Feed>,
    live: Live,
    bus: base::Feed,
    catalogs: watch::Receiver<()>,
    users: watch::Receiver<usize>,
    asks: mpsc::Receiver<Refresh>,
    chores: JoinSet<Done>,

    /// How far the model has come in the tail.
    tail: session::Cursor,
    /// The history read last, and where it was read from.
    history: Option<(Option<Saved>, Arc<Timeline>)>,
    /// The model shows something. Not before history was read once.
    ready: bool,
    reading: bool,
    /// Something happened since that read began, so read once more after it.
    again: bool,
    /// The tail has gone on without us. Only history can close the gap.
    lost: bool,
    /// Who waits for the read under way, and who for the one after it.
    waiting: Vec<Refresh>,
    waiting_next: Vec<Refresh>,

    snapshot: Arc<Snapshot>,
    harness: Arc<dyn Harness>,
    /// See [`Setting::root`].
    root: Arc<Path>,
    presets: (Presets, i64),
    family: Family,
    relating: bool,
    relate_again: bool,
    /// When to look at what delegates are doing.
    look: Option<Instant>,
    signals: Vec<Signal>,
    agents: Agents,
    settled: Option<String>,
    /// Names the history shown.
    token: Option<String>,
    /// Since when nobody reads.
    unused: Option<Instant>,
    announced: u64,
}

enum Event {
    Changed(Result<()>),
    Done(Box<Result<Done, JoinError>>),
    Asked(Refresh),
    Topic(Option<Topic>),
    Catalogs,
    Look,
    Users,
    Unused,
}

enum Done {
    History(Result<History>),
    Presets(Result<(Presets, i64)>),
    Family(Result<Family>),
    Progress(FxHashMap<SessionId, Progress>),
    Nothing,
}

struct History {
    entries: Vec<Entry>,
    /// Where the tail was when `entries` were taken.
    from: session::Cursor,
    saved: Option<Saved>,
    timeline: Arc<Timeline>,
    weight: usize,
    changes: TurnChanges,
}

/// Run until nobody has read for a while, or the conversation is over. `retire`
/// takes the feed out of the registry, unless someone has just come back.
pub async fn start(
    context: Arc<Context>,
    mut ending: Ending,
    asks: mpsc::Receiver<Refresh>,
    retire: impl Fn(&Arc<Feed>) -> bool,
) {
    let kept = match Keeper::load(context, ending.feed.clone(), asks).await {
        Ok(mut keeper) => keeper.run(&retire).await,
        Err(error) => Err(error),
    };
    ending.error = kept.err();
}

/// Tells readers that nothing more will come. Made before the keeper, so that
/// they hear of it even if the engine stops and drops the keeper half-way or
/// never runs it.
pub struct Ending {
    feed: Arc<Feed>,
    error: Option<Error>,
}
impl Ending {
    pub fn new(feed: Arc<Feed>) -> Self {
        Self { feed, error: None }
    }
}
impl Drop for Ending {
    fn drop(&mut self) {
        let error = self.error.take().unwrap_or_else(super::gone);
        self.feed.status.send_replace(Status::Over(Arc::new(error)));
    }
}

impl Keeper {
    async fn load(
        context: Arc<Context>,
        feed: Arc<Feed>,
        asks: mpsc::Receiver<Refresh>,
    ) -> Result<Self> {
        let id = feed.session;
        // Before the first look, so that nothing falls in between.
        let (bus, catalogs) = (context.bus.subscribe(), context.catalogs.news());
        let mut live = context.sessions.watch(id).await?;
        let snapshot = live.snapshot()?;
        let harness = context.harness(&snapshot.harness)?.clone();
        let (history, presets, family) = tokio::join!(
            read_history(context.clone(), id, live.clone(), None),
            read_presets(context.clone()),
            Family::read(&context.sessions, id),
        );
        let history = history?;
        // Where it is saved says where it takes place. A new one is not saved.
        let root = match &history.saved {
            Some(saved) => saved.cwd.clone(),
            None => {
                let place = context.workplace.place(snapshot.task).await;
                place.map(|place| place.cwd).unwrap_or_default()
            }
        };
        let mut keeper = Self {
            live,
            bus,
            catalogs,
            users: feed.users.subscribe(),
            asks,
            chores: JoinSet::new(),
            tail: history.from,
            history: None,
            ready: false,
            reading: true,
            again: false,
            lost: true,
            waiting: vec![],
            waiting_next: vec![],
            snapshot,
            harness,
            root: root.into(),
            presets: presets.unwrap_or_else(|error| {
                tracing::warn!(?error, "could not read presets");
                Default::default()
            }),
            family: family.unwrap_or_else(|error| {
                tracing::warn!(session = %id, ?error, "could not read related conversations");
                Family::default()
            }),
            relating: false,
            relate_again: false,
            look: None,
            signals: vec![],
            agents: Agents::default(),
            settled: None,
            token: None,
            unused: None,
            announced: 0,
            context,
            feed,
        };
        keeper.read_catalog();
        keeper.adopt(history);
        keeper.refresh();
        Ok(keeper)
    }

    async fn run(&mut self, retire: &impl Fn(&Arc<Feed>) -> bool) -> Result<()> {
        loop {
            self.announce();
            match self.next().await {
                Event::Changed(changed) => {
                    changed?;
                    self.follow()?;
                }
                Event::Done(done) => self.finished(*done)?,
                Event::Asked(reply) => {
                    self.waiting_next.push(reply);
                    self.read_history();
                }
                Event::Topic(topic) => self.heard(topic),
                Event::Catalogs => self.refresh(),
                Event::Look => {
                    self.look = None;
                    let (sessions, ids) = (self.context.sessions.clone(), self.family.running());
                    self.chores
                        .spawn(async move { Done::Progress(Family::look(&sessions, ids).await) });
                }
                Event::Users => {}
                Event::Unused => {
                    if retire(&self.feed) {
                        return Ok(());
                    }
                    self.unused = None;
                }
            }
        }
    }

    async fn next(&mut self) -> Event {
        let used = *self.users.borrow_and_update() > 0;
        let since = if used { None } else { Some(*self.unused.get_or_insert_with(Instant::now)) };
        self.unused = since;
        let unused = since.map(|since| since + self.context.limits.linger);
        let at = |when: Option<Instant>| async move {
            match when {
                Some(when) => sleep_until(when).await,
                None => std::future::pending().await,
            }
        };
        let (id, task) = (self.feed.session, self.snapshot.task);
        let children = self.family.running();
        let ours = |topic| match topic {
            Topic::Settings => true,
            Topic::Session(changed, _) => changed == task,
            Topic::History(changed) | Topic::Changes(changed) => changed == id,
            Topic::Chat(changed) => children.contains(&changed),
            _ => false,
        };
        tokio::select! {
            changed = self.live.changed() => Event::Changed(changed),
            Some(done) = self.chores.join_next() => Event::Done(Box::new(done)),
            Some(reply) = self.asks.recv() => Event::Asked(reply),
            change = self.bus.wait(ours) => Event::Topic(change.map(|change| change.topic)),
            Ok(()) = self.catalogs.changed() => Event::Catalogs,
            () = at(self.look) => Event::Look,
            Ok(()) = self.users.changed() => Event::Users,
            () = at(unused) => Event::Unused,
            () = self.feed.dismissed.notified(), if !used => Event::Unused,
        }
    }

    /// `None` stands for any topic: some were missed.
    fn heard(&mut self, topic: Option<Topic>) {
        let is = |wanted: fn(Topic) -> bool| topic.is_none_or(wanted);
        if is(|topic| topic == Topic::Settings) {
            let context = self.context.clone();
            self.chores.spawn(async { Done::Presets(read_presets(context).await) });
        }
        if is(|topic| matches!(topic, Topic::Session(..))) {
            self.relate();
        }
        if is(|topic| matches!(topic, Topic::History(_) | Topic::Changes(_))) {
            self.read_history();
        }
        if is(|topic| matches!(topic, Topic::Chat(_))) && self.look.is_none() {
            self.look = Some(Instant::now() + self.context.limits.progress);
        }
    }

    fn finished(&mut self, done: Result<Done, JoinError>) -> Result<()> {
        match done {
            Ok(Done::History(Ok(history))) => self.adopt(history),
            Ok(Done::History(Err(error))) => {
                self.reading = false;
                for reply in self.waiting.drain(..) {
                    let _ = reply.send(Err(error.duplicate()));
                }
                if self.lost {
                    // What is shown may be wrong by now, so say that it is over.
                    // Readers come back, and the next feed tries again.
                    return Err(error);
                }
                tracing::warn!(session = %self.feed.session, ?error, "could not read history");
                self.read_on();
            }
            // Two reads can overtake each other.
            Ok(Done::Presets(Ok((presets, revision)))) => {
                if revision > self.presets.1 {
                    self.presets = (presets, revision);
                }
            }
            Ok(Done::Presets(Err(error))) => tracing::warn!(?error, "could not read presets"),
            Ok(Done::Family(family)) => {
                self.relating = false;
                match family {
                    Ok(family) => self.family = family.after(&self.family),
                    Err(error) => {
                        let session = self.feed.session;
                        tracing::warn!(%session, ?error, "could not read related conversations");
                    }
                }
                if std::mem::take(&mut self.relate_again) {
                    self.relate();
                }
            }
            Ok(Done::Progress(progress)) => self.family.progress.extend(progress),
            Ok(Done::Nothing) => return Ok(()),
            Err(error) => {
                let failure = Error::internal("The conversation could not be read.");
                return Err(failure.source_error(error));
            }
        }
        self.refresh();
        Ok(())
    }

    // The transcript.

    /// Something changed in the live conversation.
    fn follow(&mut self) -> Result<()> {
        let now = self.live.snapshot()?;
        let before = std::mem::replace(&mut self.snapshot, now);
        let now = self.snapshot.clone();
        if now.harness != before.harness {
            self.harness = self.context.harness(&now.harness)?.clone();
            self.read_catalog();
        }
        let mut matters = state::differs(&before, &now);
        match self.live.read(Some(self.tail)) {
            (Read::Changes(changes), tail) if !self.lost => {
                let shown = &mut *self.feed.shown.lock();
                for change in changes {
                    // A prompt or a notice can show in the state as well.
                    matters |= matches!(&change, Change::Item(entry)
                        if matches!(entry.item.body, Body::User(_) | Body::Notice(_)));
                    shown.model.apply(change);
                }
                self.tail = tail;
            }
            (Read::Changes(_), _) => {}
            (Read::Tail(_), _) => {
                self.lost = true;
                self.read_history();
            }
        }
        if before.turn.phase != Phase::Idle && now.turn.phase == Phase::Idle {
            self.read_history();
        }
        self.note_settled(&before, &now);
        if matters {
            self.refresh();
        }
        Ok(())
    }

    /// Deliveries that are not on their way any more. The desktop then asks how
    /// the one it is unsure about ended.
    fn note_settled(&mut self, before: &Snapshot, now: &Snapshot) {
        let on_the_way = |state: &Snapshot, id: &str| {
            state.queue.iter().chain(state.sent.iter()).any(|prompt| *prompt.id == *id)
        };
        let gone = before.queue.iter().chain(before.sent.iter()).rev();
        let mut gone =
            gone.filter(|prompt| !on_the_way(now, &prompt.id) && is_delivery_id(&prompt.id));
        if let Some(prompt) = gone.next() {
            self.settled = Some(prompt.id.to_string());
        }
    }

    fn read_history(&mut self) {
        if self.reading {
            self.again = true;
            return;
        }
        self.reading = true;
        self.waiting.append(&mut self.waiting_next);
        let read = read_history(
            self.context.clone(),
            self.feed.session,
            self.live.clone(),
            self.history.clone(),
        );
        self.chores.spawn(async { Done::History(read.await) });
    }
    /// A read is over. Start the next one if there is reason to.
    fn read_on(&mut self) {
        if std::mem::take(&mut self.again) || !self.waiting_next.is_empty() {
            self.read_history();
        }
    }

    /// Show what was read.
    fn adopt(&mut self, read: History) {
        self.reading = false;
        let History { mut entries, from, saved, timeline, weight, changes } = read;
        let before = self.history.replace((saved.clone(), timeline.clone()));
        self.feed.weight.store(weight, Ordering::Relaxed);
        let (Read::Changes(news), tail) = self.live.read(Some(from)) else {
            // More happened meanwhile than the tail remembers.
            self.lost = true;
            self.read_history();
            return;
        };
        catch_up(&mut entries, news);
        self.tail = tail;
        self.lost = false;
        self.ready = true;

        let token = saved.as_ref().map(|saved| {
            let parts = [saved.native_id.as_bytes(), &timeline.epoch.to_le_bytes()];
            digest_hex(parts)[..16].to_owned()
        });
        let rewritten = before.is_some_and(|(_, before)| !before.items.is_empty())
            && self.token.is_some()
            && self.token != token;
        self.token = token;
        {
            let shown = &mut *self.feed.shown.lock();
            let breaks = shown.model.breaks();
            shown.model.replace(timeline, entries, changes);
            // Readers of older pages have to hear of it even if the end of the
            // conversation looks the same, and only an opening tells them.
            if rewritten && shown.model.breaks() == breaks {
                shown.model.restart();
            }
            shown.saved = saved;
        }
        for reply in self.waiting.drain(..) {
            // Whoever asked may have gone.
            let _ = reply.send(Ok(()));
        }
        self.read_on();
    }

    // The state around it.

    fn relate(&mut self) {
        if std::mem::replace(&mut self.relating, true) {
            self.relate_again = true;
            return;
        }
        let (sessions, id) = (self.context.sessions.clone(), self.feed.session);
        self.chores.spawn(async move { Done::Family(Family::read(&sessions, id).await) });
    }

    fn read_catalog(&mut self) {
        let (context, harness) = (self.context.clone(), self.harness.clone());
        self.chores.spawn(async move {
            // It arrives as news, for every feed of this harness.
            if let Err(error) = context.catalogs.read(&*harness, false).await {
                tracing::warn!(harness = harness.info().id, ?error, "could not read models");
            }
            Done::Nothing
        });
    }

    /// Work out the state again and note whether it reads differently.
    fn refresh(&mut self) {
        let now = &self.snapshot;
        let shown = &mut *self.feed.shown.lock();
        let model = &mut shown.model;
        model.set_running(match (now.turn.phase, &now.turn.prompt, &now.turn.item) {
            (Phase::Idle, ..) => Running::No,
            (_, _, Some(item)) => Running::From(item.clone()),
            (_, Some(_), None) => Running::Awaited,
            (_, None, None) => Running::ByItself,
        });
        let view = model.view();
        let recent = view.len().saturating_sub(SIGNALS)..view.len();
        let exchange = view.exchange_start(view.len()).max(recent.start);
        self.signals = state::signals(view.range(exchange..recent.end));
        self.agents.see(&now.work);
        self.agents.complete(&now.work, &mut self.signals);
        let active = model.active().cloned();
        let state = state::state(&Inputs {
            snapshot: now,
            harnesses: &self.context.harnesses,
            info: self.harness.info(),
            catalog: now
                .catalog
                .clone()
                .or_else(|| self.context.catalogs.get(&now.harness))
                .as_deref(),
            presets: &self.presets.0,
            presets_revision: self.presets.1,
            family: &self.family,
            signals: &self.signals,
            active: active.as_deref(),
            history: self.token.as_deref(),
            settled: self.settled.as_deref(),
            uploads: &self.context.uploads,
        });
        shown.task = Some(now.task);
        shown.archived = now.archived;
        shown.setting = Some(Setting { harness: self.harness.clone(), root: self.root.clone() });
        match to_raw_value(&state) {
            Ok(state) if state.get() == shown.state.get() => {}
            Ok(state) => {
                shown.state = state.into();
                shown.model.state_changed();
            }
            Err(error) => tracing::error!(%error, "the state could not be written"),
        }
    }

    /// Wake readers if there is anything new for them.
    fn announce(&mut self) {
        let (at, stale) = {
            let shown = &mut *self.feed.shown.lock();
            (shown.model.at(), shown.model.take_stale())
        };
        if let Some((from, epoch)) = stale {
            self.feed.rows.lock().changed(from, epoch);
        }
        if self.ready && at != self.announced {
            self.announced = at;
            self.feed.status.send_replace(Status::Live);
        }
    }
}

async fn read_history(
    context: Arc<Context>,
    id: SessionId,
    live: Live,
    before: Option<(Option<Saved>, Arc<Timeline>)>,
) -> Result<History> {
    // First the tail, then history: see `session::tail`.
    let (read, from) = live.read(None);
    let entries = match read {
        Read::Tail(entries) => entries,
        Read::Changes(_) => return Err(Error::internal("The whole tail was asked for.")),
    };
    let (harness, saved) = context.sessions.saved(id).await?;
    let timeline = async {
        let Some(saved) = saved.clone() else { return Ok(Timeline::empty()) };
        // Only the same history can be read on from where we were.
        let before = before.filter(|(known, _)| known.as_ref() == Some(&saved));
        let previous = before.map(|(_, timeline)| timeline);
        context.harness(&harness)?.history(saved, previous).await
    };
    let (timeline, changes) = tokio::join!(timeline, context.changes.turns(id));
    let timeline = timeline?;
    let changes = changes.unwrap_or_else(|error| {
        tracing::warn!(session = %id, ?error, "could not read what turns changed");
        vec![]
    });
    live.saved(&timeline, from);
    let (weight, changes) = (timeline.weight(), changes.into_iter().collect());
    Ok(History { entries, from, saved, timeline, weight, changes })
}

async fn read_presets(context: Arc<Context>) -> Result<(Presets, i64)> {
    let presets = context.sessions.presets().await?;
    Ok((presets.value, presets.revision))
}

/// Bring a copy of the tail up to date.
fn catch_up(entries: &mut Vec<Entry>, news: Vec<Change>) {
    let mut places: FxHashMap<harness::ItemId, usize> =
        (0..).zip(&*entries).map(|(at, entry)| (entry.item.id.clone(), at)).collect();
    for change in news {
        match change {
            Change::Item(entry) => match places.get(&entry.item.id) {
                Some(&at) => entries[at] = entry,
                None => {
                    places.insert(entry.item.id.clone(), entries.len());
                    entries.push(entry);
                }
            },
            Change::Append { id, text: more } => {
                let entry = places.get(&id).and_then(|&at| entries.get_mut(at));
                if let Some(entry) = entry
                    && let Body::Assistant { text, .. } | Body::Thinking { text } =
                        &mut Arc::make_mut(&mut entry.item).body
                {
                    text.push_str(&more);
                }
            }
            Change::Remove { id } => {
                entries.retain(|entry| entry.item.id != id);
                places =
                    (0..).zip(&*entries).map(|(at, entry)| (entry.item.id.clone(), at)).collect();
            }
            Change::Prompt { .. } => {}
        }
    }
}
