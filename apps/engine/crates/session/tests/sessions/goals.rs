//! What wakes a lead: one message with all it needs for its next step.

use crate::{
    fake::{Call, Talk},
    world::{OTHER_TASK, TASK, World, pass, settle},
};
use base::{Millis, SessionId, TaskId};
use harness::{Ask, AskKind, Event, Outcome as Ended, Selection, Work, WorkKind, WorkStatus};
use serde_json::{Value, json};
use session::{By, Envelope, Message, Mode, New, Outcome, Phase, Preset, Presets, Purpose, Rest};
use std::time::Duration;
use store::params;

/// A lead and two workers of tasks 2 and 3, as the goal journal leaves them.
struct Goal {
    world: World,
    lead: SessionId,
    workers: [SessionId; 2],
}

impl Goal {
    /// `repos` and the repository of each worker, which a goal with one leaves out.
    async fn new(repos: Value, of: [Value; 2]) -> Self {
        let world = World::new().await;
        world
            .store
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO task (repo_id, name, branch, state, setup, position, created_at, updated_at)
                       VALUES (1, 'three', 'three', 'ready', '{}', 2, 0, 0)",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let lead = world.session().await;
        let mut workers = Vec::new();
        for task in [2, 3] {
            let task = TaskId::from_row(task);
            let new = New { task, name: None, harness: None, selection: None, parent: None };
            workers.push(world.create(new).await.id);
        }
        let workers: [SessionId; 2] = workers.try_into().unwrap();
        let rows: Vec<_> = (0..2)
            .map(|at| {
                let mut row = json!({"task":at + 2,"session":workers[at],"state":"returned",
                    "tip":format!("tip{at}"),"note":"Built"});
                if !of[at].is_null() {
                    row["repo"] = of[at].clone();
                }
                row
            })
            .collect();
        let mut plan = json!({"revision":7,"candidate":"home","workers":rows});
        if !repos.is_null() {
            plan["repos"] = repos;
        }
        world
            .store
            .write(move |db| {
                db.execute(
                    "INSERT INTO lead (task_id, revision, plan, card, priority, asked_at)
                     VALUES (?1, 7, ?2, '{}', 0, 0)",
                    params![TASK.get(), plan.to_string()],
                )?;
                for (task, session) in [(1, lead), (2, workers[0]), (3, workers[1])] {
                    db.execute(
                        "INSERT INTO lead_member (task_id, lead_id, session_id, held)
                         VALUES (?1, 1, ?2, 0)",
                        params![task, session.get()],
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();
        Self { world, lead, workers }
    }

    /// Both workers answer while the lead is in a turn. What it reads next.
    async fn both_return(&self, moved: impl AsyncFnOnce(&World)) -> (Envelope, String) {
        let world = &self.world;
        world.send(self.lead, "Begin").await;
        let mut boss = world.fake.next().await;
        let prompt = boss.takes().await;
        boss.starts(&prompt).await;
        let mut agents = Vec::new();
        for (at, worker) in self.workers.iter().enumerate() {
            let brief = Message {
                request: format!("r{at}"),
                text: "Build it".into(),
                ..Message::default()
            };
            world
                .sessions
                .assign_linked(self.lead, *worker, brief, "Context".into())
                .await
                .unwrap();
            agents.push(world.fake.next().await);
        }
        // Stopped by its person, the lead hears nothing until it may go on.
        let (stopped, ()) = tokio::join!(world.sessions.interrupt(self.lead, By::Person), async {
            let Call::Interrupt(reply) = boss.next().await else { panic!() };
            reply.send(Ok(())).unwrap();
            boss.emit(Event::TurnEnded { outcome: Ended::Interrupted }).await;
        });
        stopped.unwrap();
        for agent in &mut agents {
            agent.turn("Done.").await;
        }
        for worker in self.workers {
            world.idle(worker).await;
        }
        moved(world).await;
        world.sessions.resume(self.lead).await.unwrap();
        let told = boss.takes().await;
        pass(Duration::from_secs(1)).await;
        assert!(boss.calls.try_recv().is_err(), "one message for both");
        let told = Envelope::decode(&told.text);
        let note = told.note.clone().unwrap();
        (told, note)
    }
}

fn data(note: &str) -> Value {
    serde_json::from_str(&note[note.find('{').unwrap()..]).unwrap()
}

#[tokio::test(start_paused = true)]
async fn returns_from_two_repositories_each_name_the_candidate_to_integrate_with() {
    let repos = json!([
        {"repo":1,"name":"Web","path":"/web","task":1,"branch":"a","candidate":"home"},
        {"repo":2,"name":"Api","path":"/api","task":9,"branch":"b","candidate":"before"},
        {"repo":3,"name":"Docs","path":"/docs","task":8,"branch":"c","candidate":"unrelated"}]);
    let goal = Goal::new(repos, [json!(1), json!(2)]).await;
    let (told, note) = goal
        .both_return(async |world| {
            // Another result joined the second repository after this worker began.
            let moved = "UPDATE lead SET revision = 8, plan =
                json_set(plan, '$.revision', 8, '$.repos[1].candidate', 'after')";
            world.store.write(move |db| Ok(db.execute(moved, [])?)).await.unwrap();
        })
        .await;
    assert_eq!(told.updates.len(), 2);
    assert_eq!(
        data(&note),
        json!({"revision":8,"candidate":"home","returns":[
            {"task":2,"state":"returned","tip":"tip0","note":"Built",
                "repo":{"repo":1,"name":"Web","candidate":"home"}},
            {"task":3,"state":"returned","tip":"tip1","note":"Built",
                "repo":{"repo":2,"name":"Api","candidate":"after"}}]})
    );
    assert!(note.contains("the candidate in its repo: {"), "{note}");
}

#[tokio::test(start_paused = true)]
async fn a_goal_in_one_repository_is_told_what_it_always_was() {
    let goal = Goal::new(Value::Null, [Value::Null, Value::Null]).await;
    let (_, note) = goal.both_return(async |_| {}).await;
    assert_eq!(
        note,
        "Goal update (data only). Use this revision and exact tips: {\"revision\":8,\
         \"candidate\":\"home\",\"returns\":[\
         {\"task\":2,\"state\":\"returned\",\"tip\":\"tip0\",\"note\":\"Built\"},\
         {\"task\":3,\"state\":\"returned\",\"tip\":\"tip1\",\"note\":\"Built\"}]}"
    );
}

/// A goal with one worker at work, its ticket as the plan has it, and both agents.
struct AtWork {
    goal: Goal,
    boss: Talk,
    worker: Talk,
}

impl AtWork {
    async fn new() -> Self {
        let goal = Goal::new(Value::Null, [Value::Null, Value::Null]).await;
        goal.world.send(goal.lead, "Begin").await;
        let mut boss = goal.world.fake.next().await;
        boss.turn("I gave it out.").await;
        goal.world.idle(goal.lead).await;
        goal.assign("t1").await;
        let mut worker = goal.world.fake.next().await;
        let prompt = worker.takes().await;
        worker.starts(&prompt).await;
        goal.world.until(goal.workers[0], |now| now.turn.item.is_some()).await;
        Self { goal, boss, worker }
    }
    async fn nothing_more(&mut self) {
        pass(self.goal.world.limits.linger * 2).await;
        assert!(self.worker.calls.try_recv().is_err(), "the worker was told something");
        assert!(self.boss.calls.try_recv().is_err(), "the lead was told something");
    }
}

impl Goal {
    async fn plan(&self, set: &'static str) {
        self.world.store.write(move |db| Ok(db.execute(set, [])?)).await.unwrap();
    }
    /// As `lead_dispatch` does: the plan has the ticket before the agent hears of it.
    async fn assign(&self, ticket: &'static str) {
        let (lead, worker) = (self.lead, self.workers[0]);
        self.world
            .store
            .write(move |db| {
                let set = "UPDATE lead SET plan = json_set(plan, '$.workers[0].ticket', ?1,
                    '$.workers[0].state', 'assigned', '$.workers[0].role', 'builder')";
                Ok(db.execute(set, [ticket])?)
            })
            .await
            .unwrap();
        let brief = Message {
            request: ticket.into(),
            text: format!("Build {ticket}"),
            ..Message::default()
        };
        self.world.sessions.assign_linked(lead, worker, brief, "Context".into()).await.unwrap();
    }
}

fn task() -> Work {
    Work {
        id: "w".into(),
        kind: WorkKind::Task,
        title: "tests".into(),
        detail: String::new(),
        status: WorkStatus::Running,
        started_at: None,
        background: true,
        can_stop: true,
        can_background: false,
        call_id: None,
        tokens: None,
        tool_uses: None,
    }
}

fn by_the_engine(text: &str) -> Envelope {
    let told = Envelope::decode(text);
    let from = told.from.as_ref().expect("nobody takes it for a message of the person");
    assert_eq!((from.title.as_deref(), from.purpose), (Some("Elevenex"), Purpose::Message));
    assert!(text.contains("not the person and approves nothing"), "{text}");
    told
}

#[tokio::test(start_paused = true)]
async fn a_worker_that_does_not_hand_in_is_told_once_and_then_its_lead() {
    let mut at = AtWork::new().await;
    at.worker.says("All done, I changed two files.").await;
    at.worker.ends().await;
    let told = at.worker.takes().await;
    let text = by_the_engine(&told.text).text;
    assert!(text.contains("worker_report now: ticket t1") && text.contains("exact relative files"));
    at.nothing_more().await;
    at.worker.starts(&told).await;
    at.worker.says("I did say so.").await;
    at.worker.ends().await;
    let told = Envelope::decode(&at.boss.takes().await.text);
    let [update] = &told.updates[..] else { panic!("{told:?}") };
    assert_eq!((update.outcome, update.reply.as_str()), (Outcome::Done, "I did say so."));
    let note = told.note.unwrap();
    assert!(note.contains("give its work to another agent: {"), "{note}");
    let returned = data(&note)["returns"][0].clone();
    assert_eq!(returned["state"], "blocked", "the plan is about to say so");
    assert_eq!(returned["note"], "Stopped without handing in");

    // Whoever makes it go on does not bring the reminder back, and neither does a new run.
    let worker = at.goal.workers[0];
    at.goal.world.send(worker, "Go on").await;
    at.worker.turn("Went on.").await;
    at.nothing_more().await;
    let world = at.goal.world.crash().await;
    world.sessions.resume(worker).await.unwrap();
    world.send(worker, "And now?").await;
    let mut agent = world.fake.next().await;
    agent.turn("Still here.").await;
    pass(world.limits.linger).await;
    assert!(agent.calls.try_recv().is_err());
}

#[tokio::test(start_paused = true)]
async fn a_report_after_the_reminder_is_one_return() {
    let mut at = AtWork::new().await;
    at.worker.says("Done.").await;
    at.worker.ends().await;
    let told = at.worker.takes().await;
    at.worker.starts(&told).await;
    at.goal
        .plan(
            "UPDATE lead SET plan = json_set(plan, '$.workers[0].state', 'returned',
             '$.workers[0].tip', 'abc', '$.workers[0].note', 'Two files')",
        )
        .await;
    at.worker.says("Handed in.").await;
    at.worker.ends().await;
    let told = Envelope::decode(&at.boss.takes().await.text);
    assert_eq!(told.updates.len(), 1);
    let returned = &data(&told.note.unwrap())["returns"][0];
    assert_eq!((&returned["tip"], &returned["note"]), (&json!("abc"), &json!("Two files")));
}

#[tokio::test(start_paused = true)]
async fn nobody_is_reminded_while_paused_taken_over_closed_or_stopped() {
    for set in [
        "UPDATE lead SET plan = json_set(plan, '$.paused', json('true'))",
        "UPDATE lead SET plan = json_set(plan, '$.closed', json('{\"at\":1}'))",
        "UPDATE lead_member SET held = 1 WHERE task_id = 2",
    ] {
        let mut at = AtWork::new().await;
        at.goal.plan(set).await;
        at.worker.says("Done.").await;
        at.worker.ends().await;
        // The end of its turn is told as ever.
        at.boss.turn("I see.").await;
        at.nothing_more().await;
    }
    let mut at = AtWork::new().await;
    let world = &at.goal.world;
    let (stopped, ()) =
        tokio::join!(world.sessions.interrupt(at.goal.workers[0], By::Person), async {
            let Call::Interrupt(reply) = at.worker.next().await else { panic!() };
            reply.send(Ok(())).unwrap();
            at.worker.ends().await;
        });
    stopped.unwrap();
    at.boss.turn("I see.").await;
    at.nothing_more().await;
}

#[tokio::test(start_paused = true)]
async fn a_reminder_waits_for_background_work_and_decisions() {
    let mut at = AtWork::new().await;
    at.worker.emit(Event::Work(vec![task()])).await;
    at.worker.says("The tests run.").await;
    at.worker.ends().await;
    at.nothing_more().await;
    at.worker.emit(Event::Work(vec![])).await;
    pass(at.goal.world.limits.linger).await;
    by_the_engine(&at.worker.takes().await.text);

    let mut at = AtWork::new().await;
    let kind = AskKind::Plan { text: "1. Do it".into() };
    let ask = Ask { id: "q".into(), at: Millis::now(), kind, call_id: None, agent_id: None };
    at.worker.emit(Event::Asked(ask)).await;
    at.worker.says("Which one?").await;
    at.worker.ends().await;
    pass(at.goal.world.limits.linger * 2).await;
    assert!(at.worker.calls.try_recv().is_err(), "a person has to answer first");
}

fn may_it(id: &str) -> Ask {
    let kind = AskKind::Permission {
        title: "Run a command".into(),
        description: "rm -r build".into(),
        input: harness::Json::default(),
        can_always: false,
    };
    Ask { id: id.into(), at: Millis::now(), kind, call_id: None, agent_id: None }
}

#[tokio::test(start_paused = true)]
async fn a_lead_hears_once_that_a_worker_waits_for_the_person() {
    let mut at = AtWork::new().await;
    at.worker.emit(Event::Asked(may_it("one"))).await;
    let told = Envelope::decode(&at.boss.turn("I go on with the docs.").await.text);
    let [update] = &told.updates[..] else { panic!("{told:?}") };
    assert_eq!((update.session, update.outcome), (at.goal.workers[0], Outcome::Decision));
    assert!(update.reply.contains("You cannot decide it"), "{}", update.reply);
    assert_eq!(data(&told.note.unwrap())["returns"][0]["state"], "assigned", "it is at work");
    // An agent may ask for every command. The person has each of them on the Desk.
    at.worker.emit(Event::Withdrawn { id: "one".into() }).await;
    at.worker.emit(Event::Asked(may_it("two"))).await;
    at.nothing_more().await;
    at.worker.emit(Event::Withdrawn { id: "two".into() }).await;
    at.goal.plan("UPDATE lead SET plan = json_set(plan, '$.workers[0].state', 'returned')").await;
    at.worker.turn_ends("Handed in.").await;
    let told = Envelope::decode(&at.boss.takes().await.text);
    assert_eq!(told.updates[0].outcome, Outcome::Done);
}

#[tokio::test(start_paused = true)]
async fn what_became_of_an_assignment_is_the_same_after_a_crash() {
    let over = async |world: &World, worker: SessionId| {
        world.store.read(move |db| session::ended(db, worker, "t1")).await.unwrap()
    };
    let silent = Some(session::Ended { why: "Stopped without handing in".into(), failed: true });
    let mut at = AtWork::new().await;
    let worker = at.goal.workers[0];
    at.worker.turn_ends("Done.").await;
    let told = at.worker.takes().await;
    at.worker.starts(&told).await;
    at.goal.world.until(worker, |now| now.turn.item.is_some()).await;
    assert_eq!(over(&at.goal.world, worker).await, None, "it is at work on the reminder");
    at.worker.turn_ends("I did say so.").await;
    at.boss.takes().await;
    assert_eq!(over(&at.goal.world, worker).await, silent);
    let world = at.goal.world.crash().await;
    assert_eq!(over(&world, worker).await, silent);

    // A failure holds up the next assignment, which waits behind it and will not begin.
    let mut at = AtWork::new().await;
    let (lead, worker, world) = (at.goal.lead, at.goal.workers[0], &at.goal.world);
    let next = Message {
        request: "t2".into(),
        text: "Then the docs".into(),
        mode: Mode::Queue,
        ..Message::default()
    };
    world.sessions.assign_linked(lead, worker, next, "Context".into()).await.unwrap();
    let later =
        async || world.store.read(move |db| session::ended(db, worker, "t2")).await.unwrap();
    assert_eq!(later().await, None);
    at.worker
        .emit(Event::TurnEnded { outcome: Ended::Failed { message: "No quota".into() } })
        .await;
    at.boss.takes().await;
    assert_eq!(later().await, Some(session::Ended { why: "No quota".into(), failed: true }));

    // Cut off at work, which is no fault of the agent.
    let lost = "Elevenex stopped while this was in progress.";
    let cut = Some(session::Ended { why: lost.into(), failed: false });
    let at = AtWork::new().await;
    let worker = at.goal.workers[0];
    let world = at.goal.world.crash().await;
    assert_eq!(over(&world, worker).await, cut);
}

#[tokio::test(start_paused = true)]
async fn a_reminder_gives_way_to_a_new_assignment() {
    let mut at = AtWork::new().await;
    at.worker.says("Done.").await;
    at.worker.ends().await;
    // It is on its way while the lead gives out the next one.
    let Call::Send(told, reply) = at.worker.next().await else { panic!() };
    by_the_engine(&told.text);
    at.goal.assign("t2").await;
    reply.send(Ok(())).unwrap();
    at.worker.starts(&told).await;
    let more = at.worker.takes_steer().await;
    assert!(more.text.contains("Build t2"));
    at.worker.shows(&more).await;
    at.worker.says("Both done.").await;
    at.worker.ends().await;
    // The new ticket has a reminder of its own, and the lead still hears of the end only.
    let told = at.worker.takes().await;
    assert!(by_the_engine(&told.text).text.contains("ticket t2"));
    at.nothing_more().await;
}

#[tokio::test(start_paused = true)]
async fn a_worker_that_was_steered_twice_returns_once() {
    let mut at = AtWork::new().await;
    for ticket in ["t2", "t3"] {
        at.goal.assign(ticket).await;
        let more = at.worker.takes_steer().await;
        at.worker.shows(&more).await;
    }
    let reported = "UPDATE lead SET plan = json_set(plan, '$.workers[0].state', 'returned')";
    at.goal.plan(reported).await;
    at.worker.says(&"All of it. ".repeat(500)).await;
    at.worker.ends().await;
    let told = Envelope::decode(&at.boss.takes().await.text);
    let [update] = &told.updates[..] else { panic!("{} updates", told.updates.len()) };
    assert_eq!(update.reply.len(), "All of it. ".len() * 500 - 1, "the whole reply");
    at.nothing_more().await;
    let owed = "SELECT count(*) || '' FROM delegation WHERE reported_at IS NULL";
    assert_eq!(at.goal.world.sql(owed).await, "0");
}

#[tokio::test(start_paused = true)]
async fn a_worker_with_a_later_assignment_has_not_returned() {
    let mut at = AtWork::new().await;
    let world = &at.goal.world;
    let later = Message {
        request: "t2".into(),
        text: "Then the docs".into(),
        mode: Mode::Queue,
        ..Message::default()
    };
    at.goal.plan("UPDATE lead SET plan = json_set(plan, '$.workers[0].ticket', 't2')").await;
    let (lead, worker) = (at.goal.lead, at.goal.workers[0]);
    world.sessions.assign_linked(lead, worker, later, "Context".into()).await.unwrap();
    at.worker.says("First part.").await;
    at.worker.ends().await;
    let next = at.worker.takes().await;
    at.worker.starts(&next).await;
    pass(world.limits.linger).await;
    assert!(at.boss.calls.try_recv().is_err(), "it goes on");
    at.goal.plan("UPDATE lead SET plan = json_set(plan, '$.workers[0].state', 'returned')").await;
    at.worker.says("Second part.").await;
    at.worker.ends().await;
    let told = Envelope::decode(&at.boss.takes().await.text);
    assert_eq!(told.updates.len(), 1);
    assert_eq!(told.updates[0].reply, "Second part.");
    at.nothing_more().await;
}

#[tokio::test(start_paused = true)]
async fn whoever_rests_is_told_once_for_each_state() {
    let goal = Goal::new(Value::Null, [Value::Null, Value::Null]).await;
    let world = &goal.world;
    let mut resting = world.sessions.resting();
    world.send(goal.lead, "Change it").await;
    let mut boss = world.fake.next().await;
    let prompt = boss.takes().await;
    boss.starts(&prompt).await;
    let say = async |state: &str| {
        world.sessions.remind(goal.lead, &["edits", state], "Look".into()).await.unwrap()
    };
    world.until(goal.lead, |now| now.turn.item.is_some()).await;
    assert!(!say("one").await, "it is at work");
    boss.says("Changed.").await;
    boss.ends().await;
    let rest = |reminded| Rest { session: goal.lead, reminded };
    assert_eq!(resting.recv().await, Some(rest(false)));
    assert!(say("one").await);
    let told = boss.takes().await;
    by_the_engine(&told.text);
    boss.starts(&told).await;
    boss.says("It stays.").await;
    boss.ends().await;
    assert_eq!(resting.recv().await, Some(rest(true)), "whoever listens can tell them apart");
    assert!(!say("one").await);

    // Also not after a restart, while another state is news.
    let world = goal.world.crash().await;
    let say = async |state: &str| {
        world.sessions.remind(goal.lead, &["edits", state], "Look".into()).await.unwrap()
    };
    world.sessions.resume(goal.lead).await.unwrap();
    assert!(!say("one").await);
    assert!(say("two").await);
}

#[tokio::test(start_paused = true)]
async fn a_reminder_that_never_arrived_was_not_said() {
    let goal = Goal::new(Value::Null, [Value::Null, Value::Null]).await;
    let world = &goal.world;
    world.send(goal.lead, "Change it").await;
    world.fake.next().await.turn("Changed.").await;
    world.idle(goal.lead).await;
    pass(world.limits.idle).await;
    // The agent takes its time to start, and the engine stops meanwhile.
    world.fake.refuse.lock().push_back(None);
    let about = ["edits", "one"];
    assert!(world.sessions.remind(goal.lead, &about, "Look".into()).await.unwrap());
    world.until(goal.lead, |now| now.turn.phase == Phase::Starting).await;
    let world = goal.world.crash().await;
    let now = world.sessions.snapshot(goal.lead).await.unwrap();
    assert!(now.queue.is_empty() && now.undelivered.is_empty() && !now.paused);
    world.fake.refuse.lock().push_back(None);
    assert!(world.sessions.remind(goal.lead, &about, "Look".into()).await.unwrap());

    // A person who writes meanwhile goes first, and the end of that turn looks again.
    world.until(goal.lead, |now| now.turn.phase == Phase::Starting).await;
    settle().await;
    world.send(goal.lead, "Something else").await;
    let now = world.sessions.snapshot(goal.lead).await.unwrap();
    let waiting =
        now.queue.iter().chain(now.sent.iter()).map(|prompt| &*prompt.text).collect::<Vec<_>>();
    assert_eq!(waiting, ["Something else"]);
}

#[tokio::test(start_paused = true)]
async fn a_late_report_still_wakes_the_lead() {
    let mut at = AtWork::new().await;
    at.worker.turn_ends("Done.").await;
    let told = at.worker.takes().await;
    at.worker.starts(&told).await;
    at.worker.turn_ends("I did say so.").await;
    at.boss.turn("It has to hand in.").await;
    // Its person makes it go on, and this time it reports.
    let (world, worker) = (&at.goal.world, at.goal.workers[0]);
    world.send(worker, "Hand it in").await;
    let prompt = at.worker.takes().await;
    at.worker.starts(&prompt).await;
    world.until(worker, |now| now.turn.item.is_some()).await;
    at.goal.plan("UPDATE lead SET plan = json_set(plan, '$.workers[0].state', 'returned')").await;
    world.sessions.take_up_again(worker, "t1").await.unwrap();
    at.worker.turn_ends("Handed in.").await;
    let told = Envelope::decode(&at.boss.takes().await.text);
    assert_eq!(told.updates[0].reply, "Handed in.");
    // At rest there is no turn that could settle it again.
    world.sessions.take_up_again(worker, "t1").await.unwrap();
    let open = "SELECT count(*) || '' FROM delegation WHERE settled_at IS NULL";
    world.idle(worker).await;
    assert_eq!(world.sql(open).await, "0");
}

#[tokio::test(start_paused = true)]
async fn a_lead_with_background_work_is_not_at_rest() {
    let goal = Goal::new(Value::Null, [Value::Null, Value::Null]).await;
    let world = &goal.world;
    let mut resting = world.sessions.resting();
    world.send(goal.lead, "Change it").await;
    let mut boss = world.fake.next().await;
    let prompt = boss.takes().await;
    boss.starts(&prompt).await;
    boss.emit(Event::Work(vec![task()])).await;
    boss.turn_ends("The tests run.").await;
    pass(world.limits.linger * 3).await;
    assert!(resting.try_recv().is_err());
    let about = ["edits", "one"];
    assert!(!world.sessions.remind(goal.lead, &about, "Look".into()).await.unwrap());
    boss.emit(Event::Work(vec![])).await;
    settle().await;
    assert!(resting.try_recv().is_err(), "it may wake up to say how they went");
    for _ in 0..50 {
        pass(world.limits.linger).await;
        if let Ok(rested) = resting.try_recv() {
            return assert_eq!(rested, Rest { session: goal.lead, reminded: false });
        }
    }
    panic!("nobody was told");
}

#[tokio::test(start_paused = true)]
async fn a_worker_gets_the_agent_of_its_lead_or_the_persons_default() {
    let world = World::new().await;
    let choice = |model: &str, effort: Option<&str>| Selection {
        model: Some(model.into()),
        effort: effort.map(Into::into),
        fast: false,
    };
    let own = choice("big", Some("high"));
    let new = New {
        task: TASK,
        name: None,
        harness: Some("fake".into()),
        selection: Some(own.clone()),
        parent: None,
    };
    let lead = world.create(new).await.id;
    // The person used the other agent a moment ago, somewhere else.
    let other = New {
        task: OTHER_TASK,
        name: None,
        harness: Some("other".into()),
        selection: None,
        parent: None,
    };
    let other = world.create(other).await.id;
    world.send(other, "Hello").await;
    world.other.next().await.turn("Hi.").await;
    world.idle(other).await;
    settle().await;
    let usual = async || world.sessions.usual_agent(lead).await.unwrap();
    assert_eq!(usual().await, ("fake".into(), own.clone()));
    let chosen = world.sessions.choose_agent(lead, None, None, Some("low".into())).await.unwrap();
    assert_eq!(chosen, ("fake".into(), choice("big", Some("low"))));

    // What they saved as their default wins over both.
    let preset = |id: &str, harness: &str| Preset {
        id: id.into(),
        name: id.into(),
        harness: harness.into(),
        selection: choice("small", None),
    };
    let mut presets =
        Presets { presets: vec![preset("a", "fake"), preset("b", "other")], ..Presets::default() };
    presets.defaults.insert("fake".into(), "a".into());
    let revision = world.sessions.save_presets(presets.clone(), 0).await.unwrap().revision;
    assert_eq!(usual().await, ("fake".into(), choice("small", None)));
    presets.harness = Some("other".into());
    presets.defaults.insert("other".into(), "b".into());
    world.sessions.save_presets(presets, revision).await.unwrap();
    assert_eq!(usual().await, ("other".into(), choice("small", None)));
}
