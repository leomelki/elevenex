//! Everything at once, in real time and on several threads.

use crate::{
    fake::{Call, Talk},
    world::World,
};
use base::{Error, SessionId, TaskId};
use harness::{Event, Outcome, SendError};
use parking_lot::Mutex;
use session::{By, Draft, Limits, Mode, New, PromptState};
use std::{collections::HashMap, sync::Arc, time::Duration};

/// Cheap, repeatable and good enough to vary the order of things.
struct Dice(u64);
impl Dice {
    fn roll(&mut self, sides: u64) -> u64 {
        self.0 =
            self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % sides
    }
}

type Seen = Arc<Mutex<HashMap<Arc<str>, usize>>>;

/// An agent that works, is steered, refuses, stops and sometimes dies.
async fn work(mut agent: Talk, seen: Seen, mut dice: Dice) {
    let note = |id: &Arc<str>| *seen.lock().entry(id.clone()).or_default() += 1;
    while let Some(call) = agent.calls.recv().await {
        match call {
            Call::Send(prompt, reply) => {
                note(&prompt.id);
                let late = dice.roll(2) == 0;
                if !late {
                    reply.send(Ok(())).ok();
                    agent.starts(&prompt).await;
                } else {
                    // Events overtake the answer.
                    agent.starts(&prompt).await;
                    reply.send(Ok(())).ok();
                }
                if dice.roll(12) == 0 {
                    agent.dies("The process crashed.").await;
                    return;
                }
                tokio::time::sleep(Duration::from_millis(dice.roll(4))).await;
                while let Ok(call) = agent.calls.try_recv() {
                    match call {
                        Call::Steer(joined, reply) if dice.roll(3) > 0 => {
                            note(&joined.id);
                            reply.send(Ok(())).ok();
                            agent.shows(&joined).await;
                        }
                        Call::Steer(_, reply) => {
                            let gone = Error::conflict("No turn.").code("no-turn");
                            reply.send(Err(SendError::Refused(gone))).ok();
                        }
                        Call::Interrupt(reply) => {
                            reply.send(Ok(())).ok();
                        }
                        other => panic!("{other:?}"),
                    }
                }
                agent.says("ok").await;
                agent.emit(Event::TurnEnded { outcome: Outcome::Done }).await;
            }
            // Too late for the turn it was meant for.
            Call::Steer(_, reply) => {
                let gone = Error::conflict("No turn.").code("no-turn");
                reply.send(Err(SendError::Refused(gone))).ok();
            }
            Call::Interrupt(reply) => {
                reply.send(Err(Error::conflict("Nothing is running."))).ok();
            }
            other => panic!("{other:?}"),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_prompt_arrives_once_whatever_else_happens() {
    let limits = Limits { linger: Duration::from_millis(200), warm: 3, ..Limits::default() };
    let world = Arc::new(World::with(limits, None).await);
    let seen: Seen = Arc::default();
    let agents = tokio::spawn({
        let (world, seen) = (world.clone(), seen.clone());
        async move {
            let mut dice = Dice(7);
            loop {
                let agent = world.fake.next().await;
                tokio::spawn(work(agent, seen.clone(), Dice(dice.roll(1 << 30))));
            }
        }
    });
    let mut people = Vec::new();
    for n in 0..12u64 {
        let world = world.clone();
        let new = New {
            task: TaskId::from_row(1),
            name: Some(format!("s{n}")),
            harness: None,
            selection: None,
            parent: None,
        };
        let id = world.create(new).await.id;
        people.push(tokio::spawn(async move { (id, person(&world, id, Dice(n + 100)).await) }));
    }
    let mut sent = Vec::new();
    for person in people {
        let (id, prompts) = person.await.unwrap();
        for prompt in &prompts {
            let settled = world.sessions.delivered(id, prompt, Duration::from_secs(20)).await;
            let receipt = settled.unwrap().unwrap();
            assert!(
                receipt.state.settled(),
                "{receipt:?} {:#?}",
                world.sessions.snapshot(id).await
            );
            let times = seen.lock().get(prompt).copied().unwrap_or_default();
            let expected = match receipt.state {
                PromptState::Accepted => 1..=1,
                PromptState::Unconfirmed => 0..=1,
                state => panic!("{prompt} is {}", state.as_str()),
            };
            assert!(expected.contains(&times), "{receipt:?} arrived {times} times");
        }
        sent.extend(prompts);
    }
    assert_eq!(sent.len(), 12 * 40);
    agents.abort();
    assert!(world.sessions.close(Duration::from_secs(20)).await);
}

/// Sends forty prompts, some twice, stops now and then, and always resumes.
async fn person(world: &World, id: SessionId, mut dice: Dice) -> Vec<Arc<str>> {
    let mut sent = Vec::new();
    for n in 0..40 {
        let mode = if dice.roll(3) == 0 { Mode::Queue } else { Mode::Auto };
        let draft = Draft { mode, ..Draft::text(format!("prompt {n}")) };
        sent.push(draft.id.clone());
        let twice = dice.roll(4) == 0;
        while let Err(error) = world.sessions.send(id, draft.clone()).await {
            assert!(error.has_code("queue-full"), "{error:?}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        if twice {
            world.sessions.send(id, draft).await.unwrap();
        }
        match dice.roll(10) {
            0 => drop(world.sessions.interrupt(id, By::Person).await),
            1..5 => tokio::time::sleep(Duration::from_millis(dice.roll(6))).await,
            _ => {}
        }
        world.sessions.resume(id).await.unwrap();
    }
    // A crash pauses what was still waiting. Keep going until nothing is.
    for _ in 0..4000 {
        let now = world.sessions.snapshot(id).await.unwrap();
        if now.queue.is_empty() && now.sent.is_empty() && !now.busy() {
            break;
        }
        world.sessions.resume(id).await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    sent
}
