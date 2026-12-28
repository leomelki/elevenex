//! Everything at once, in any order: an agent that writes, corrects itself and
//! saves late; edits that rewrite history; readers that are slow, leave and come
//! back. Whatever they went through, in the end all of them show the
//! conversation as it is.

use crate::{
    fake::{Talk, call, exited, notice, result, said, shell},
    reader::{Reader, list},
    world::{TASK, World, within},
};
use base::Topic;
use chat::Viewer;
use harness::{Body, Event, Item, NoticeKind, Outcome, Phase, Tone, ToolKind};
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;

/// Reproducible: the seed is in the failure message.
struct Dice(u64);
impl Dice {
    fn roll(&mut self, sides: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % sides as u64) as usize
    }
}

struct Seat {
    reader: Reader,
    viewer: Option<Viewer>,
}

struct Agent {
    talk: Talk,
    /// Everything reported and not withdrawn, in order.
    all: Vec<Arc<Item>>,
    saved: usize,
    open_calls: Vec<String>,
    calls: usize,
}

impl Agent {
    /// The agent does one thing within its turn.
    async fn acts(&mut self, dice: &mut Dice) {
        let item = match dice.roll(12) {
            0..5 if self.is_writing() => {
                let last = self.all.last_mut().unwrap();
                let long = "long ".repeat(900);
                let more = ["a", " word", "\n", "😀 é", &long][dice.roll(5)];
                return self.talk.appends(last, more).await;
            }
            0..3 => self.talk.says(["", "Hello", "Done."][dice.roll(3)]).await,
            3 => self.talk.item(Body::Thinking { text: "Hm".into() }).await,
            4 => self.talk.item(said("On it", Some(Phase::Commentary))).await,
            5 | 6 => {
                self.calls += 1;
                let id = format!("{}-c{}", self.talk.native_id, self.calls);
                self.open_calls.push(id.clone());
                let (kind, input) = match dice.roll(3) {
                    0 => (ToolKind::Shell, shell("rg x")),
                    1 => (ToolKind::Edit, json!({ "file_path": "a.rs" })),
                    _ => (ToolKind::Read, json!({ "file_path": "b.rs" })),
                };
                self.talk.item(call(&id, kind, input)).await
            }
            7 | 8 if !self.open_calls.is_empty() => {
                let at = dice.roll(self.open_calls.len());
                let id = self.open_calls.remove(at);
                let output = "output ".repeat(self.calls);
                self.talk.item(exited(&id, &output, dice.roll(3) as i64)).await
            }
            9 if !self.open_calls.is_empty() => {
                // A result that is not final yet replaces itself.
                let id = &self.open_calls[0];
                self.calls += 1;
                let item = self.talk.make(result(id, &"x".repeat(self.calls)));
                self.talk.emit(Event::Item(item.clone())).await;
                return self.note(item).await;
            }
            10 if self.all.len() > self.saved + 1 && dice.roll(4) == 0 => {
                let gone = self.all.pop().unwrap();
                return self.talk.emit(Event::Remove { id: gone.id.clone() }).await;
            }
            _ => self.talk.item(notice(NoticeKind::Hook, Tone::Danger, "Hook failed")).await,
        };
        self.note(item).await;
    }

    async fn note(&mut self, item: Arc<Item>) {
        match self.all.iter().position(|known| known.id == item.id) {
            Some(at) => {
                self.all[at] = item;
                if at < self.saved {
                    self.all.push(self.talk.says("Go on").await);
                }
            }
            None => self.all.push(item),
        }
    }

    fn is_writing(&self) -> bool {
        matches!(self.all.last().map(|item| &item.body), Some(Body::Assistant { .. }))
    }

    /// Some of what was said reaches the agent's files.
    fn saves(&mut self, world: &World, dice: &mut Dice, whole: bool) {
        let left = self.all.len() - self.saved;
        self.saved += if whole { left } else { dice.roll(left + 1) };
        // What is saved is final, except in the turn that is running, where an
        // agent may save a text or a result again.
        world.fake.save(&self.talk.native_id, &self.all[..self.saved]);
    }
}

async fn storm(seed: u64) {
    let mut dice = Dice(seed * 7919 + 1);
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "Prompt 0").await;
    let talk = world.fake.next().await;
    let mut agent = Agent { talk, all: vec![], saved: 0, open_calls: vec![], calls: 0 };
    let mut seats: Vec<Seat> = Vec::new();
    for turn in 0..6 {
        let prompt = agent.talk.prompt().await;
        let first = agent.talk.begins(&prompt).await;
        agent.all.push(first.clone());
        if turn == 0 && dice.roll(2) == 0 {
            *world.fake.slow.lock() = Duration::from_millis(dice.roll(8) as u64);
        }
        for _ in 0..dice.roll(40) {
            agent.acts(&mut dice).await;
            match dice.roll(14) {
                0 => seats.push(Seat { reader: Reader::default(), viewer: None }),
                1 => agent.saves(&world, &mut dice, false),
                2 => tokio::time::sleep(Duration::from_millis(3)).await,
                3 => world.bus.publish(Topic::History(id)),
                4 if !seats.is_empty() => {
                    let at = dice.roll(seats.len());
                    seats[at].viewer = None;
                }
                5..11 if !seats.is_empty() => {
                    let at = dice.roll(seats.len());
                    let seat = &mut seats[at];
                    if seat.viewer.is_none() {
                        let cursor = seat.reader.cursor.as_deref();
                        let viewer = world.chat.watch(TASK, id, cursor, None).await.unwrap();
                        seat.viewer = Some(viewer);
                        seat.reader.connected = false;
                    }
                    let next = seat.viewer.as_mut().unwrap().next();
                    let next = tokio::time::timeout(Duration::from_millis(5), next).await;
                    if let Ok(update) = next {
                        seat.reader.apply(&serde_json::to_value(update.unwrap()).unwrap());
                    }
                }
                _ => {}
            }
        }
        agent.open_calls.clear();
        if dice.roll(2) == 0 {
            agent.saves(&world, &mut dice, true);
        }
        let outcome = if dice.roll(5) == 0 { Outcome::Interrupted } else { Outcome::Done };
        agent.talk.emit(Event::TurnEnded { outcome }).await;
        if dice.roll(2) == 0 {
            world.changes.compared(id, &first.id, &format!("{turn}.rs"));
            world.bus.publish(Topic::History(id));
        }
        world.until(id, |state| state["canInterrupt"] == false).await;
        if world.sessions.snapshot(id).await.unwrap().paused {
            world.sessions.resume(id).await.unwrap();
        }
        let text = format!("Prompt {}", turn + 1);
        let prompts: Vec<_> = agent
            .all
            .iter()
            .filter(|item| matches!(item.body, Body::User(_)))
            .map(|item| item.id.clone())
            .collect();
        if turn > 1 && dice.roll(3) == 0 {
            // A person goes back to an earlier prompt.
            agent.saves(&world, &mut dice, true);
            let from = prompts[dice.roll(prompts.len())].to_string();
            let edit = within(world.chat.prompt_edit(TASK, id, from.clone())).await;
            let action = json!({ "type": "edit-prompt", "itemId": from,
                "revision": edit["revision"], "text": text });
            world.command(id, action).await.unwrap();
            let kept = agent.all.iter().position(|item| *item.id == *from).unwrap();
            let mut all = std::mem::take(&mut agent.all);
            all.truncate(kept);
            agent = Agent {
                talk: world.fake.next().await,
                saved: all.len(),
                all,
                open_calls: vec![],
                calls: 0,
            };
        } else {
            world.sends(id, &text).await;
        }
    }
    // The last prompt is answered at once.
    let prompt = agent.talk.prompt().await;
    agent.all.push(agent.talk.begins(&prompt).await);
    agent.all.push(agent.talk.says("The end.").await);
    agent.talk.ends().await;
    world.idle(id).await;

    let truth = world.chat.transcript(id).await.unwrap();
    let shown: Vec<&str> = truth.range(0..truth.len()).map(|item| &*item.id).collect();
    let said: Vec<&str> = agent.all.iter().map(|item| &*item.id).collect();
    assert_eq!(shown, said, "the transcript is what the agent said");
    for (shown, said) in truth.range(0..truth.len()).zip(&agent.all) {
        // Agents may trim what they save.
        match (&shown.body, &said.body) {
            (Body::Assistant { text: a, .. }, Body::Assistant { text: b, .. }) => {
                assert_eq!(a.trim_end(), b.trim_end());
            }
            (a, b) => assert_eq!(a, b),
        }
    }
    let mut fresh = Reader::default();
    fresh.take(&mut world.chat.watch(TASK, id, None, None).await.unwrap()).await;
    fresh.check(&truth);
    for seat in &mut seats {
        let cursor = seat.reader.cursor.as_deref();
        let mut viewer = match seat.viewer.take() {
            Some(viewer) => viewer,
            None => {
                let viewer = world.chat.watch(TASK, id, cursor, None).await.unwrap();
                seat.reader.connected = false;
                viewer
            }
        };
        seat.reader.agree(&mut viewer, &truth).await;
        seat.reader.until(&mut viewer, |reader| reader.state == fresh.state).await;
        seat.reader.check(&truth);
        // Rows of the same shape read the same, however they got here.
        for row in &seat.reader.rows {
            let same = fresh.rows.iter().find(|other| other["id"] == row["id"]);
            if let Some(same) = same
                && same.get("completedTurn").is_some() == row.get("completedTurn").is_some()
            {
                let bare = |row: &serde_json::Value| {
                    let mut row = row.clone();
                    row.as_object_mut().unwrap().remove("turnChanges");
                    row
                };
                assert_eq!(bare(same), bare(row));
            }
        }
    }

    // Paging through the whole conversation shows all of it, in both directions.
    let opened = within(world.chat.open(TASK, id, None)).await;
    let last = list(&opened["items"]).last().unwrap().clone();
    let mut pages = Reader { rows: vec![last.clone()], ..Reader::default() };
    let mut before = last["id"].clone();
    while let Some(edge) = before.as_str() {
        let page = within(world.chat.before(TASK, id, edge)).await;
        pages.rows.splice(0..0, list(&page["items"]).iter().cloned());
        before = page["before"].clone();
    }
    pages.check(&truth);
    let first = &pages.rows[0];
    let mut rows = vec![first.clone()];
    let end = |row: &serde_json::Value| {
        let end = row["completedTurn"]["endId"].as_str().or(row["id"].as_str());
        end.unwrap().to_owned()
    };
    loop {
        let page = within(world.chat.after(TASK, id, &end(rows.last().unwrap()))).await;
        rows.extend(list(&page["items"]).iter().cloned());
        if page["next"].is_null() {
            break;
        }
    }
    Reader { rows, ..Reader::default() }.check(&truth);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_reader_ends_with_the_same_conversation() {
    let number = |name| std::env::var(name).ok().and_then(|n| n.parse::<u64>().ok());
    // One storm to look at, or how many to go through.
    let seeds = match number("CHAT_STORM") {
        Some(seed) => seed..=seed,
        None => 1..=number("CHAT_STORMS").unwrap_or(24),
    };
    let room = Arc::new(Semaphore::new(16));
    let runs = seeds.map(|seed| {
        let room = room.clone();
        tokio::spawn(async move {
            let _seat = room.acquire().await;
            let run = tokio::spawn(storm(seed));
            let done = tokio::time::timeout(Duration::from_secs(60), run).await;
            assert!(matches!(done, Ok(Ok(()))), "storm {seed} failed: {:?}", done.err());
        })
    });
    for run in runs.collect::<Vec<_>>() {
        run.await.unwrap();
    }
}
