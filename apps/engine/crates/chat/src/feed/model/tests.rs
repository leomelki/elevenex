//! Every reader that applies what it is sent has, row for row, what a fresh
//! drawing of the transcript shows. Checked after every single step.

use super::*;
use crate::{
    changes::TurnChanges,
    row::Cache,
    testing::*,
    window::{Edge, Limits, Painter, Window, draw},
};
use harness::{NoticeKind, Tone, ToolKind};
use serde_json::{Value, json};

const SMALL: Limits = Limits { rows: 12, turns: 4, bytes: 1 << 20 };

struct Reader {
    cursor: Cursor,
    /// Rows as text, folded ones with the last item they cover.
    rows: Vec<(ItemId, String, Option<ItemId>)>,
    resets: usize,
}

struct Bench {
    model: Model,
    cache: Cache,
    truth: Vec<Arc<Item>>,
    /// So many of them are in history.
    saved: usize,
    readers: Vec<Reader>,
    /// Updates that were news, and those that were openings.
    told: [usize; 2],
}

fn paint(frame: &Frame, cache: &mut Cache, edge: Edge) -> Window {
    Painter { project: projector(), frame, cache }.window(edge, SMALL).unwrap()
}
fn row(item: &Arc<Item>, peer: Option<&Arc<Item>>) -> String {
    draw(projector(), &mut Cache::default(), item, peer).unwrap().json.get().to_owned()
}

impl Bench {
    fn new() -> Self {
        let model = Model::new(base::uuid().into());
        Self {
            model,
            cache: Cache::default(),
            truth: vec![],
            saved: 0,
            readers: vec![],
            told: [0; 2],
        }
    }

    fn open(&mut self, reader: Option<usize>) {
        if let Some((from, epoch)) = self.model.take_stale() {
            self.cache.changed(from, epoch);
        }
        if let Some(reader) = reader {
            let at = self.readers[reader].cursor.at;
            self.model.after(at);
        }
        let (frame, moment) = self.model.frame();
        let window = paint(&frame, &mut self.cache, Edge::End);
        // Kept rows are as good as new ones.
        let fresh = paint(&frame, &mut Cache::default(), Edge::End);
        let text = |window: &Window| -> Vec<String> {
            window.rows.iter().map(|row| row.json.get().to_owned()).collect()
        };
        assert_eq!(text(&window), text(&fresh));
        let cursor = self.model.opened(moment, Shape { open: window.open, folded: window.folded });
        let rows = window
            .rows
            .iter()
            .map(|row| (row.id.clone(), row.json.get().to_owned(), row.end.clone()));
        let rows = rows.collect();
        match reader {
            Some(at) => {
                let resets = self.readers[at].resets + 1;
                self.readers[at] = Reader { cursor, rows, resets };
            }
            None => self.readers.push(Reader { cursor, rows, resets: 1 }),
        }
    }

    /// Bring one reader up to date and compare what it has.
    fn read(&mut self, at: usize) {
        let before = self.readers[at].cursor.clone();
        let (since, now) = self.model.since(&before);
        match since {
            Since::Lost => {
                self.told[1] += 1;
                self.open(Some(at));
            }
            Since::News(news) => {
                self.told[0] += usize::from(!news.is_empty());
                let reader = &mut self.readers[at];
                let mut told: Vec<ItemId> = Vec::new();
                for news in news {
                    let id = match &news {
                        News::Row { item, .. } => item.id.clone(),
                        News::Text { id, .. } => id.clone(),
                        News::Changes { start, .. } => format!("changes:{start}").into(),
                    };
                    assert!(!told.contains(&id), "one event for each row");
                    told.push(id.clone());
                    let known = reader.rows.iter_mut().find(|(known, ..)| *known == id);
                    match (news, known) {
                        (News::Row { item, peer }, Some(known)) => {
                            assert!(known.2.is_none(), "a folded turn was sent as a row");
                            known.1 = row(&item, peer.as_ref());
                        }
                        (News::Row { item, peer }, None) => {
                            reader.rows.push((id, row(&item, peer.as_ref()), None));
                        }
                        (News::Text { more, .. }, Some(known)) => {
                            let mut value: Value = serde_json::from_str(&known.1).unwrap();
                            let text = value["text"].as_str().unwrap().to_owned() + &more;
                            value["text"] = text.into();
                            known.1 = value.to_string();
                        }
                        (News::Text { .. }, None) => panic!("text for a row that is not there"),
                        (News::Changes { .. }, known) => {
                            if known.is_none() {
                                reader.rows.push((id, String::new(), None));
                            }
                        }
                    }
                }
                assert!(now >= before.at);
                reader.cursor.at = now;
            }
        }
        self.check(at);
    }

    fn check(&self, at: usize) {
        let view = self.model.view();
        let shown: Vec<&Arc<Item>> = view.range(0..view.len()).collect();
        assert_eq!(
            shown.iter().map(|item| &*item.id).collect::<Vec<_>>(),
            self.truth.iter().map(|item| &*item.id).collect::<Vec<_>>()
        );
        let rows = &self.readers[at].rows;
        let rows: Vec<_> = rows.iter().filter(|(id, ..)| !id.starts_with("changes:")).collect();
        let Some((first, ..)) = rows.first() else { return assert!(shown.is_empty()) };
        let mut index = view.position(first).unwrap();
        let mut links = Links::at(0);
        for (id, text, end) in rows {
            let item = view.get(index).unwrap();
            assert_eq!(*id, item.id);
            match end {
                Some(end) => index = view.position(end).unwrap() + 1,
                None => {
                    let peer = links.peer(view, index).and_then(|peer| view.get(peer));
                    let mut expected: Value = serde_json::from_str(&row(item, peer)).unwrap();
                    let mut value: Value = serde_json::from_str(text).unwrap();
                    value.as_object_mut().unwrap().remove("turnChanges");
                    if self.model.unsaid == Some(index) {
                        // A text beyond its row is announced now and then.
                        let known = value["textSource"].take();
                        assert!(known["total"].as_u64() < expected["textSource"]["total"].as_u64());
                        expected["textSource"].take();
                    }
                    assert_eq!(value, expected);
                    index += 1;
                }
            }
        }
        assert_eq!(index, view.len(), "the end is missing");
    }

    fn say(&mut self, item: Arc<Item>) {
        match self.truth.iter().position(|known| known.id == item.id) {
            Some(at) => self.truth[at] = item.clone(),
            None => self.truth.push(item.clone()),
        }
        self.model.apply(Change::Item(entry(item, Anchor::End)));
    }

    /// History is read: it has the first `saved` items, the tail has the rest and
    /// may still have some of the former.
    fn load(&mut self, saved: usize, overlap: usize, changes: TurnChanges) {
        self.saved = saved.max(self.saved).min(self.truth.len());
        let live = self.truth.iter().enumerate().skip(self.saved.saturating_sub(overlap));
        let live = live.map(|(at, item)| {
            let before = at.checked_sub(1).map(|before| self.truth[before].id.clone());
            entry(item.clone(), before.map_or(Anchor::End, Anchor::After))
        });
        let live = live.collect();
        self.model.replace(timeline(self.truth[..self.saved].to_vec()), live, changes);
    }
}

fn entry(item: Arc<Item>, anchor: Anchor) -> Entry {
    Entry { item, anchor, prompt: None }
}

fn dice(state: &mut u64, sides: usize) -> usize {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    usize::try_from(*state % sides as u64).unwrap()
}

#[test]
fn any_reader_at_any_moment_has_what_a_fresh_drawing_shows() {
    let mut told = [0; 2];
    for seed in 1..=200_u64 {
        let mut state = seed * 0x9e37_79b9;
        let mut roll = |sides| dice(&mut state, sides);
        let mut bench = Bench::new();
        let (mut n, mut calls, mut changes) = (0, Vec::new(), TurnChanges::default());
        for _ in 0..120 {
            n += 1;
            let id = format!("i{n}");
            match roll(16) {
                0 => {
                    let running = Running::From(id.as_str().into());
                    bench.say(item(&id, n, user("Prompt")));
                    bench.model.set_running(running);
                }
                1 => bench.model.set_running(Running::No),
                2 => bench.model.set_running(Running::ByItself),
                3 | 4 => bench.say(item(&id, n, answer("Said"))),
                5 | 6 => {
                    calls.push(id.clone());
                    bench.say(item(
                        &id,
                        n,
                        call(&id, ToolKind::Shell, &json!({ "command": "ls" })),
                    ));
                }
                7 if !calls.is_empty() => {
                    let of = calls[roll(calls.len())].clone();
                    bench.say(item(&format!("{of}:r"), n, result(&of, &id, Some(0))));
                }
                8..=10 => {
                    let last = bench.truth.last().cloned();
                    if let Some(mut last) = last
                        && let Body::Assistant { text, .. } = &mut Arc::make_mut(&mut last).body
                    {
                        let more = "é😀".repeat([1, 2, 9, 900, 9_000][roll(5)]);
                        text.push_str(&more);
                        let id = last.id.clone();
                        *bench.truth.last_mut().unwrap() = last;
                        bench.model.apply(Change::Append { id, text: more });
                    }
                }
                11 => bench.say(item(&id, n, notice(NoticeKind::Hook, Tone::Info, "Hook"))),
                12 if roll(4) == 0 && bench.truth.len() > bench.saved => {
                    let gone = bench.truth.pop().unwrap();
                    bench.model.apply(Change::Remove { id: gone.id.clone() });
                }
                13 => {
                    if let Some(prompt) = bench.truth.iter().find(|item| starts(item))
                        && roll(2) == 0
                    {
                        changes.extend(on_record(&prompt.id, &id));
                    }
                    let saved = roll(bench.truth.len() + 1);
                    bench.load(saved, roll(4), changes.clone());
                }
                14 if bench.readers.len() < 4 => bench.open(None),
                _ => bench.model.state_changed(),
            }
            if !bench.readers.is_empty() && roll(3) == 0 {
                let at = roll(bench.readers.len());
                bench.read(at);
            }
        }
        bench.model.set_running(Running::No);
        (0..bench.readers.len()).for_each(|at| bench.read(at));
        told = [told[0] + bench.told[0], told[1] + bench.told[1]];
    }
    // Both ways were taken often, or this proves little.
    assert!(told.iter().all(|times| *times > 1_000), "{told:?}");
}

#[test]
fn a_reader_with_folded_turns_starts_anew_when_one_changes() {
    let mut bench = Bench::new();
    bench.say(item("p", 0, user("Go")));
    bench.say(item("c", 1, call("c", ToolKind::Shell, &json!({ "command": "ls" }))));
    bench.say(item("a", 2, answer("Started it")));
    bench.open(None);
    assert!(bench.readers[0].rows[0].2.is_some());
    // The result of a call in it comes late.
    bench.say(item("c:r", 3, result("c", "done", Some(0))));
    bench.read(0);
    assert_eq!((bench.readers[0].resets, bench.readers[0].rows.len()), (2, 1));
    // The next exchange is news.
    bench.say(item("q", 4, user("And now?")));
    bench.read(0);
    assert_eq!((bench.readers[0].resets, bench.readers[0].rows.len()), (2, 2));
}

#[test]
fn withdrawing_a_comparison_invalidates_live_and_cached_rows() {
    let mut bench = Bench::new();
    bench.say(item("p", 0, user("Go")));
    bench.say(item("c", 1, call("c", ToolKind::Shell, &json!({ "command": "ls" }))));
    bench.say(item("a", 2, answer("Finished")));
    bench.load(3, 0, on_record("p", "gone.rs"));
    bench.open(None);
    assert!(bench.readers[0].rows[0].1.contains("gone.rs"));
    bench.load(3, 0, TurnChanges::default());
    bench.read(0);
    assert!(!bench.readers[0].rows[0].1.contains("gone.rs"));
    bench.open(None);
    assert!(!bench.readers[1].rows[0].1.contains("gone.rs"));
}

#[test]
fn updates_nobody_read_take_one_place_in_the_log() {
    let mut bench = Bench::new();
    bench.say(item("p", 0, user("Go")));
    bench.model.set_running(Running::From("p".into()));
    bench.say(item("a", 1, answer("")));
    bench.open(None);
    let at = bench.model.at();
    for _ in 0..10_000 {
        bench.model.apply(Change::Append { id: "a".into(), text: "x".into() });
    }
    assert_eq!(bench.model.at(), at + 1);
    let (since, _) = bench.model.since(&bench.readers[0].cursor.clone());
    assert!(matches!(since, Since::News(news)
        if matches!(&*news, [News::Text { more, .. }] if more.len() == 10_000)));
}

#[test]
fn pages_meet_without_gaps_whatever_their_size() {
    let mut items = Vec::new();
    for turn in 0..9 {
        items.push(item(&format!("p{turn}"), turn, user("Go")));
        for step in 0..(turn * 7) {
            let id = format!("c{turn}-{step}");
            items.push(item(&id, turn, call(&id, ToolKind::Read, &json!({}))));
        }
        items.push(item(&format!("a{turn}"), turn, answer("Done")));
    }
    let mut bench = Bench::new();
    items.iter().for_each(|item| bench.say(item.clone()));
    // The turn before the last is still open to the reader.
    bench.model.set_running(Running::From("p7".into()));
    let (frame, _) = bench.model.frame();
    let covers = |window: &Window| -> usize {
        let count = |row: &Arc<crate::row::Row>| match &row.end {
            Some(end) => {
                frame.view.position(end).unwrap() + 1 - frame.view.position(&row.id).unwrap()
            }
            None => 1,
        };
        window.rows.iter().map(count).sum()
    };
    let mut window = paint(&frame, &mut Cache::default(), Edge::End);
    let mut seen = covers(&window);
    while let Some(before) = &window.before {
        assert!(window.leading.is_some() || window.rows[0].starts);
        let at = frame.view.position(before).unwrap();
        window = paint(&frame, &mut Cache::default(), Edge::Before(at));
        seen += covers(&window);
    }
    assert_eq!(seen, items.len());
    let (mut from, mut seen) = (0, 0);
    loop {
        let window = paint(&frame, &mut Cache::default(), Edge::From(from));
        seen += covers(&window);
        let Some(after) = &window.after else { break };
        from = frame.view.position(after).unwrap() + 1;
    }
    assert_eq!(seen, items.len());
}

#[test]
fn an_old_item_reported_again_does_not_pull_new_ones_along() {
    let mut bench = Bench::new();
    for (n, id) in ["p", "start", "a", "q", "b"].into_iter().enumerate() {
        let body = if id.len() == 1 { user(id) } else { answer(id) };
        bench.truth.push(item(id, i64::try_from(n).unwrap(), body));
    }
    let after = |id: &str| Anchor::After(id.into());
    let (again, news) = (item("start", 1, answer("ended")), item("n", 9, answer("news")));
    // The tail has the old item as the one before the new.
    let live = vec![entry(again.clone(), after("b")), entry(news.clone(), after("start"))];
    bench.model.replace(timeline(bench.truth.clone()), live, TurnChanges::default());
    bench.truth[1] = again;
    bench.truth.push(news);
    bench.open(None);
    bench.check(0);
}

#[test]
fn cursors_have_one_spelling() {
    let feed = base::uuid();
    let text = format!("{feed}:12:3");
    assert_eq!(text.parse::<Cursor>().unwrap().to_string(), text);
    for bad in
        ["", "a:1:1", &format!("{feed}:1"), &format!("{feed}:1:2:3"), &format!("{feed}:-1:2")]
    {
        assert!(bad.parse::<Cursor>().is_err(), "{bad}");
    }
}
