//! Who looks at an app, and how much of it each of them gets.
//!
//! The helper encodes the app once, for as long as somebody looks. Everybody
//! gets the same bytes, but a slow connection only holds up itself: whoever falls
//! behind misses pictures until the next one that can be shown by itself.

use crate::{
    input::Input,
    problem::Problem,
    wire::{Order, Picture, Tongue},
};
use base::{Error, Kind, Result};
use bytes::Bytes;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tokio::{
    sync::{Notify, mpsc, oneshot},
    time::Instant,
};

/// Sent to one viewer and not yet shown there.
const AHEAD: usize = 8;
const AHEAD_BYTES: usize = 1 << 20;
const MOST_VIEWERS: usize = 8;
/// Input the helper has not answered yet.
const MOST_WAITING: usize = 256;
const LONGEST: usize = 8 << 10;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Packet {
    /// Words about the app: [`View`] or `{"refused": reason}`.
    Text(String),
    /// A picture after its header, see [`crate::HEADER`].
    Picture(Bytes),
}

/// What there is to see.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Sight {
    #[default]
    Starting,
    Live,
    /// The app has no window now.
    Waiting,
    /// The machine's screen is locked.
    Locked,
    /// Somebody at the machine ended it.
    Ended,
    Failed,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct View {
    pub sight: Sight,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Why something a person did went nowhere.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Refusal {
    /// The window changed or takes nothing now.
    Unavailable,
    Permission,
    Foreground,
    Window,
}

struct Looking {
    packets: mpsc::UnboundedSender<Packet>,
    /// Number and size of what is on its way.
    sent: VecDeque<(u32, usize)>,
    /// Can show nothing before the next whole picture.
    lost: bool,
}
impl Looking {
    fn has_room(&self) -> bool {
        self.sent.len() < AHEAD
            && self.sent.iter().map(|(_, size)| size).sum::<usize>() < AHEAD_BYTES
    }
}

/// What the machine needs, or does not need any more.
pub(crate) enum News {
    Needs(Problem),
    Solved(Problem),
}

enum Asked {
    Input(u32),
    Still(oneshot::Sender<Result<Bytes>>),
}

#[derive(Default)]
struct State {
    /// The app has ended.
    over: bool,
    viewers: FxHashMap<u32, Looking>,
    last_viewer: u32,
    /// Whose keys and buttons the app has.
    hands: Option<u32>,
    /// Pictures of this run so far, and before the helper last began to look.
    number: u32,
    began: u32,
    /// Pictures that every viewer has done with.
    done: u32,
    /// Scenes since the helper last began to look, and before that.
    scene: u32,
    scenes_before: u32,
    whole_asked: bool,
    view: View,
    /// When to begin again after the helper stopped looking.
    again: Option<Instant>,
    last_order: u32,
    asked: FxHashMap<u32, Asked>,
}

pub(crate) struct Screen {
    state: Mutex<State>,
    tongue: Tongue,
    orders: mpsc::UnboundedSender<String>,
    stirred: Notify,
}

impl Screen {
    pub fn new(tongue: Tongue) -> (Arc<Self>, mpsc::UnboundedReceiver<String>) {
        let (orders, lines) = mpsc::unbounded_channel();
        (Arc::new(Self { state: Mutex::default(), tongue, orders, stirred: Notify::new() }), lines)
    }

    /// Returns its id. False if the helper does not know this order.
    fn order(&self, state: &mut State, order: &Order) -> Option<u32> {
        // 0 would ask for no receipt.
        state.last_order = state.last_order.checked_add(1).unwrap_or(1);
        let line = self.tongue.line(state.last_order, order)?;
        // Lost if the helper is gone, like everything else about this run.
        let _ = self.orders.send(line);
        Some(state.last_order)
    }
    fn begin(&self, state: &mut State) {
        state.again = None;
        state.began = state.number;
        state.done = state.number;
        state.scenes_before += state.scene;
        state.scene = 0;
        state.whole_asked = false;
        state.viewers.values_mut().for_each(|viewer| {
            viewer.lost = true;
            viewer.sent.clear();
        });
        self.order(state, &Order::Watch);
    }

    pub fn look(self: &Arc<Self>) -> Result<Viewer> {
        let mut state = self.state.lock();
        if state.over {
            return Err(ended());
        }
        if state.viewers.len() >= MOST_VIEWERS {
            return Err(Error::conflict("Too many windows show this app.").code("too-many-viewers"));
        }
        let (packets, incoming) = mpsc::unbounded_channel();
        state.last_viewer += 1;
        let id = state.last_viewer;
        let first = state.viewers.is_empty();
        // Somebody who comes back wants it to be tried again.
        let resting = matches!(state.view.sight, Sight::Ended | Sight::Failed);
        let looking = Looking { packets, sent: VecDeque::new(), lost: true };
        state.viewers.insert(id, looking);
        if first || resting {
            state.view = View::default();
            self.tell_view(&state);
            self.begin(&mut state);
        } else {
            self.tell_view(&state);
            self.ask_whole(&mut state);
        }
        Ok(Viewer { id, screen: self.clone(), incoming })
    }

    fn tell_view(&self, state: &State) {
        let Ok(text) = serde_json::to_string(&state.view) else { return };
        for viewer in state.viewers.values() {
            let _ = viewer.packets.send(Packet::Text(text.clone()));
        }
    }
    fn show_view(&self, state: &mut State, view: View) {
        if state.view != view {
            state.view = view;
            self.tell_view(state);
        }
    }
    fn ask_whole(&self, state: &mut State) {
        if !state.whole_asked && self.order(state, &Order::Whole).is_some() {
            state.whole_asked = true;
        }
    }

    pub fn picture(&self, picture: Picture) {
        let mut state = self.state.lock();
        if state.viewers.is_empty() {
            return;
        }
        state.number = state.number.wrapping_add(1);
        if picture.fresh || state.scene == 0 {
            state.scene += 1;
        }
        let (number, scene) = (state.number, state.scenes_before + state.scene);
        let (key, size) = (picture.key, picture.len());
        let bytes = picture.numbered(number, scene);
        if key {
            state.whole_asked = false;
        }
        for viewer in state.viewers.values_mut() {
            viewer.lost = !viewer.has_room() || (viewer.lost && !key);
            if !viewer.lost {
                viewer.sent.push_back((number, size));
                let _ = viewer.packets.send(Packet::Picture(bytes.clone()));
            }
        }
        self.settle(&mut state);
        self.show_view(&mut state, View { sight: Sight::Live, detail: None });
    }

    /// Tell the helper how far the quickest viewer is, and that somebody needs a
    /// picture to begin with.
    fn settle(&self, state: &mut State) {
        let number = state.number;
        let done = |viewer: &Looking| viewer.sent.front().map_or(number, |(first, _)| first - 1);
        // Who waits for a whole picture holds up nobody and hurries nobody.
        let following = state.viewers.values().filter(|viewer| !viewer.lost);
        let quickest = following.map(done).max().unwrap_or(number);
        if quickest > state.done && self.tongue.is_paced() {
            state.done = quickest;
            let shown = quickest - state.began;
            self.order(state, &Order::Shown(shown));
        }
        if state.viewers.values().any(|viewer| viewer.lost && viewer.sent.is_empty()) {
            self.ask_whole(state);
        }
    }

    fn seen(&self, viewer: u32, number: u32) {
        let mut state = self.state.lock();
        let Some(viewer) = state.viewers.get_mut(&viewer) else { return };
        while viewer.sent.front().is_some_and(|(first, _)| *first <= number) {
            viewer.sent.pop_front();
        }
        self.settle(&mut state);
    }

    fn act(&self, viewer: u32, scene: u32, input: Input) {
        let mut state = self.state.lock();
        if state.view.sight != Sight::Live {
            return self.refuse(&state, viewer, Refusal::Unavailable);
        }
        // Whoever acts has the app. What the other one held is let go.
        if state.hands != Some(viewer) {
            self.let_go(&mut state);
            state.hands = Some(viewer);
        }
        // A press often opens something. The release still has to arrive, or the
        // button stays down for good.
        let now = state.scenes_before + state.scene;
        let stale = scene != now;
        if stale && !input.lets_go() || state.asked.len() >= MOST_WAITING {
            // Moving over it says nothing about a window that is gone.
            if !matches!(input, Input::Move { .. }) {
                self.refuse(&state, viewer, Refusal::Unavailable);
            }
            return;
        }
        let order = Order::Act(if stale { 0 } else { state.scene }, input);
        // Nobody misses a move, or a release of what was not pressed any more.
        if let Some(id) = self.order(&mut state, &order)
            && !matches!(&order, Order::Act(_, input) if input.lets_go() || matches!(input, Input::Move { .. }))
        {
            state.asked.insert(id, Asked::Input(viewer));
        }
    }
    fn refuse(&self, state: &State, viewer: u32, why: Refusal) {
        if let (Some(viewer), Ok(why)) = (state.viewers.get(&viewer), serde_json::to_value(why)) {
            let text = serde_json::json!({ "refused": why }).to_string();
            let _ = viewer.packets.send(Packet::Text(text));
        }
    }
    fn let_go(&self, state: &mut State) {
        if state.hands.take().is_some() {
            self.order(state, &Order::Release);
        }
    }

    fn leave(&self, viewer: u32) {
        let mut state = self.state.lock();
        if state.viewers.remove(&viewer).is_none() {
            return;
        }
        if state.hands == Some(viewer) {
            self.let_go(&mut state);
        }
        if state.viewers.is_empty() {
            state.again = None;
            self.order(&mut state, &Order::Unwatch);
        } else {
            self.settle(&mut state);
        }
    }

    /// A PNG of the app as it is now.
    pub fn still(&self) -> Result<oneshot::Receiver<Result<Bytes>>> {
        let mut state = self.state.lock();
        if state.over {
            return Err(ended());
        }
        let (tell, told) = oneshot::channel();
        let id = self.order(&mut state, &Order::Still).ok_or_else(|| {
            Error::unavailable("Pictures of apps are not available on this system yet.")
                .code("no-picture")
        })?;
        state.asked.insert(id, Asked::Still(tell));
        Ok(told)
    }
    pub fn still_made(&self, id: u32, png: Bytes) {
        if let Some(Asked::Still(tell)) = self.state.lock().asked.remove(&id) {
            let _ = tell.send(Ok(png));
        }
    }

    /// Returns what it says about what somebody has to do on the machine.
    pub fn receipt(&self, id: u32, flag: u8) -> Option<News> {
        let mut state = self.state.lock();
        if id == 0 {
            return self.stopped(&mut state, flag).map(News::Needs);
        }
        match state.asked.remove(&id)? {
            Asked::Still(tell) => {
                let _ = tell
                    .send(Err(Error::conflict("The app shows no window now.").code("no-window")));
                None
            }
            Asked::Input(viewer) => {
                let why = match flag {
                    1 => return Some(News::Solved(Problem::MacosAccessibility)),
                    2 => Refusal::Permission,
                    3 => Refusal::Foreground,
                    4 => Refusal::Window,
                    _ => Refusal::Unavailable,
                };
                self.refuse(&state, viewer, why);
                let needs = News::Needs(Problem::MacosAccessibility);
                (why == Refusal::Permission).then_some(needs)
            }
        }
    }

    /// The helper of a Mac looks at one window and says when that is over.
    fn stopped(&self, state: &mut State, flag: u8) -> Option<Problem> {
        if state.viewers.is_empty() {
            return None;
        }
        let soon = |delay| Some(Instant::now() + Duration::from_millis(delay));
        let (sight, again, problem) = match flag {
            20 => (Sight::Locked, soon(2000), None),
            21 => (Sight::Failed, None, Some(Problem::MacosScreenRecording)),
            22 => (Sight::Waiting, soon(500), None),
            23 => (Sight::Live, soon(0), None),
            25 => (Sight::Failed, None, Some(Problem::MacosDesktopConnection)),
            26 => (Sight::Ended, None, None),
            _ => (Sight::Failed, None, None),
        };
        state.again = again;
        self.show_view(state, View { sight, detail: None });
        self.stirred.notify_one();
        problem
    }

    /// What the helper says about itself.
    pub fn told(&self, words: &str) {
        let mut state = self.state.lock();
        let (word, detail) = words.split_once(' ').unwrap_or((words, ""));
        let sight = match word {
            // Said by the picture that follows.
            "live" => return,
            "waiting" => Sight::Waiting,
            "locked" => Sight::Locked,
            _ => Sight::Failed,
        };
        let detail = (!detail.is_empty()).then(|| detail.to_owned());
        self.show_view(&mut state, View { sight, detail });
    }

    /// Begins again when that is due. Never returns.
    pub async fn keep_looking(&self) {
        loop {
            let again = self.state.lock().again;
            tokio::select! {
                () = self.stirred.notified() => {}
                () = tokio::time::sleep_until(again.unwrap_or_else(Instant::now)), if again.is_some() => {
                    let mut state = self.state.lock();
                    if state.again.take().is_some() && !state.viewers.is_empty() {
                        self.begin(&mut state);
                    }
                }
            }
        }
    }

    pub fn end(&self) {
        let mut state = self.state.lock();
        state.over = true;
        state.viewers.clear();
        state.asked.clear();
    }
}

fn ended() -> Error {
    Error::conflict("This app is not running.").code("not-running")
}

/// Somebody who looks at an app, until this is dropped.
pub struct Viewer {
    id: u32,
    screen: Arc<Screen>,
    incoming: mpsc::UnboundedReceiver<Packet>,
}

impl Viewer {
    /// `None` once the app has ended.
    pub async fn next(&mut self) -> Option<Packet> {
        self.incoming.recv().await
    }

    /// Something from the other end:
    /// `{"seen": number}`, `{"scene": number, "input": …}` or `{"release": true}`.
    pub fn say(&self, text: &str) -> Result<()> {
        #[derive(Deserialize)]
        #[serde(untagged, deny_unknown_fields)]
        enum Said {
            Seen { seen: u32 },
            Act { scene: u32, input: Input },
            Release { release: bool },
        }
        if text.len() > LONGEST {
            return Err(Error::too_large("This is too long for the app."));
        }
        let said = serde_json::from_str(text).map_err(|error| {
            Error::new(Kind::Invalid, "The app cannot be sent this.").source_error(error)
        })?;
        match said {
            Said::Seen { seen } => self.screen.seen(self.id, seen),
            Said::Act { scene, input } => {
                input.check()?;
                self.screen.act(self.id, scene, input);
            }
            Said::Release { release } => {
                let mut state = self.screen.state.lock();
                if release && state.hands == Some(self.id) {
                    self.screen.let_go(&mut state);
                }
            }
        }
        Ok(())
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        self.screen.leave(self.id);
    }
}
