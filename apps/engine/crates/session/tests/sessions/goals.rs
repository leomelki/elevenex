//! What wakes a lead: one message with all it needs for its next step.

use crate::{
    fake::Call,
    world::{TASK, World, pass},
};
use base::{SessionId, TaskId};
use harness::{Event, Outcome as Ended};
use serde_json::{Value, json};
use session::{By, Envelope, Message, New};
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
