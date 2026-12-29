use super::{Leads, model::*};
use base::{Error, Millis, Result, SessionId, TaskId, Topic, digest_hex};
use serde_json::{Value, json};
use store::{OptionalExtension, Transaction, params};

pub enum Claim {
    Replay(Value),
    Latest(Option<Box<Goal>>),
}

impl Leads {
    pub async fn restore(&self) -> Result<()> {
        self.store.write(|db| {
            db.execute(
                "UPDATE lead_action SET problem='The engine stopped during this change. Check the conversation and checkout before proceeding.'
                 WHERE result IS NULL AND problem IS NULL", [])?;
            Ok(())
        }).await?;
        let mut cursor = 0;
        loop {
            let page=self.store.read(move |db| {
                let mut statement=db.prepare(
                    "SELECT m.task_id, session_id, held FROM lead_member m JOIN task t ON t.id=m.task_id
                     WHERE m.task_id>?1 AND t.state!='finished' ORDER BY m.task_id LIMIT 128")?;
                let rows=statement.query_map([cursor], |row| {
                    Ok((row.get::<_,i64>(0)?,row.get::<_,i64>(1)?,row.get::<_,bool>(2)?))
                })?;
                Ok(rows.collect::<Result<Vec<_>,_>>()?)
            }).await?;
            if page.is_empty() {
                break;
            }
            for (task, session, held) in page {
                cursor = task;
                let writer = (!held).then(|| SessionId::from_row(session));
                self.sessions.reserve_checkout(TaskId::from_row(task), writer).await?;
            }
        }
        Ok(())
    }

    pub async fn membership(&self, session: SessionId) -> Result<TaskId> {
        self.store
            .read(move |db| {
                let lead = db
                    .query_row(
                        "SELECT lead_id FROM lead_member WHERE session_id=?1",
                        [session.get()],
                        |r| r.get(0),
                    )
                    .optional()?;
                Ok(TaskId::from_row(
                    lead.ok_or_else(|| Error::forbidden("This session has no goal assignment."))?,
                ))
            })
            .await
    }

    pub async fn claim(&self, request: &Request, key: String) -> Result<Claim> {
        let digest = digest_hex([serde_json::to_vec(request)?.as_slice()]);
        let task = request.task.get();
        let revision = request.revision;
        self.store
            .write(move |db| {
                let previous = db
                    .query_row(
                        "SELECT digest,result,problem FROM lead_action WHERE request=?1",
                        [&key],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, Option<String>>(1)?,
                                r.get::<_, Option<String>>(2)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((saved, result, problem)) = previous {
                    if saved != digest {
                        return Err(
                            Error::invalid("Use the same arguments with this request ID.").into()
                        );
                    }
                    if let Some(result) = result {
                        return Ok(Claim::Replay(serde_json::from_str(&result)?));
                    }
                    let message = problem.unwrap_or_else(|| {
                        "This action is still unconfirmed. Read the goal before proceeding.".into()
                    });
                    return Err(Error::conflict(message).code("unconfirmed").into());
                }
                let current = db
                    .query_row("SELECT revision,plan FROM lead WHERE task_id=?1", [task], |r| {
                        Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?))
                    })
                    .optional()?;
                if current.as_ref().map_or(0, |row| row.0) != revision {
                    return Err(stale().into());
                }
                let occupied: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM lead_member WHERE task_id=?1 AND lead_id!=?1)",
                    [task],
                    |r| r.get(0),
                )?;
                if occupied {
                    return Err(Error::forbidden("A linked worker cannot manage a goal.").into());
                }
                let claimed = db.execute(
                    "INSERT OR IGNORE INTO lead_action(request,task_id,revision,digest,at)
                 VALUES (?1,?2,?3,?4,?5)",
                    params![key, task, revision, digest, Millis::now().0],
                )?;
                if claimed == 0 {
                    return Err(Error::conflict(
                        "A plan change is underway. Read the goal again when it finishes.",
                    )
                    .code("plan-busy")
                    .into());
                }
                Ok(Claim::Latest(current.map(|(_, text)| serde_json::from_str(&text)).transpose()?))
            })
            .await
    }

    /// The plan, leases and assignment ticket exist together before the agent can act.
    pub async fn record(&self, goal: &Goal, key: String) -> Result<()> {
        let goal = goal.clone();
        let id = goal.task.get();
        self.store.write(move |db| {
            let plan=serde_json::to_string(&goal)?;
            if plan.len()>240_000 {
                return Err(Error::invalid("This goal is full. Shorten the plan or continue in another goal.").into());
            }
            let (card,priority,asked)=goal.card();
            db.execute(
                "INSERT INTO lead(task_id,revision,plan,card,priority,asked_at) VALUES(?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(task_id) DO UPDATE SET plan=excluded.plan, revision=excluded.revision,
                 card=excluded.card, priority=excluded.priority, asked_at=excluded.asked_at",
                params![id,goal.revision,plan,card.to_string(),priority,asked])?;
            bind(db,id,goal.task,goal.session,goal.paused)?;
            for w in &goal.workers {
                if w.changed==goal.revision || goal.paused {
                    bind(db,id,w.task,w.session,goal.paused || w.state!=State::Assigned)?;
                }
            }
            db.execute("UPDATE lead_action SET plan=?2 WHERE request=?1",params![key,plan])?;
            // Keep receipts, but do not retain an unbounded copy of each full plan.
            db.execute(
                "UPDATE lead_action SET plan=NULL WHERE task_id=?1 AND revision<?2 AND plan IS NOT NULL",
                params![id,goal.revision.saturating_sub(24)])?;
            Ok(())
        }).await
    }

    pub async fn complete(&self, task: TaskId, key: String, outcome: &Result<Value>) -> Result<()> {
        let result = outcome.as_ref().ok().map(Value::to_string);
        let problem = outcome.as_ref().err().map(|e| e.message().to_owned());
        self.store
            .write(move |db| {
                db.execute(
                    "UPDATE lead_action SET result=?2,problem=?3 WHERE request=?1",
                    params![key, result, problem],
                )?;
                Ok(())
            })
            .await?;
        self.bus.publish(Topic::Lead(task));
        Ok(())
    }

    /// The top decisions have their own index. A quiet project's older question can
    /// outrank today's newest goal, even when its task is outside the visible page.
    pub async fn desk(&self, before: Option<TaskId>, task: Option<TaskId>) -> Result<Value> {
        let active = self.sessions.active();
        let running = active
            .iter()
            .filter(|(_, _, state)| *state == session::Status::Running)
            .map(|(id, _, _)| *id)
            .collect::<Vec<_>>();
        let waiting = active
            .into_iter()
            .filter_map(|(id, _, state)| (state == session::Status::Waiting).then_some(id.get()))
            .collect::<Vec<_>>();
        let waiting = serde_json::to_string(&waiting)?;
        self.store
            .read(move |db| {
                let visible = "SELECT l.card, l.revision, t.name FROM lead l
                           JOIN task t ON t.id=l.task_id JOIN repo r ON r.id=t.repo_id
                           JOIN project p ON p.id=r.project_id
                           WHERE t.finished_at IS NULL AND p.archived_at IS NULL";
                let read = |tail: &str, parameter: i64| -> store::Outcome<Vec<Value>> {
                    let mut query = db.prepare_cached(&format!("{visible} {tail}"))?;
                    let mut rows = query.query([parameter])?;
                    let mut result = Vec::new();
                    while let Some(row) = rows.next()? {
                        let mut item: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
                        item["revision"] = row.get::<_, u32>(1)?.into();
                        item["title"] = row.get::<_, String>(2)?.into();
                        result.push(item);
                    }
                    Ok(result)
                };
                let mut items = read(
                    "AND l.task_id<?1 ORDER BY l.task_id DESC LIMIT 33",
                    before.map_or(i64::MAX, TaskId::get),
                )?;
                let more = items.len() > 32;
                items.truncate(32);
                let mut pinned = if before.is_none() {
                    read(
                        "AND l.priority>0 ORDER BY l.priority DESC,l.asked_at,l.task_id LIMIT ?1",
                        32,
                    )?
                } else {
                    Vec::new()
                };
                if let Some(task) = task {
                    pinned.extend(read(
                        "AND l.task_id=(SELECT lead_id FROM lead_member WHERE task_id=?1)",
                        task.get(),
                    )?);
                }
                pinned.retain(|p| !items.iter().any(|i| i["task"] == p["task"]));
                let mut requests = Vec::new();
                if waiting != "[]" {
                    // Names and destination only. The original conversation still
                    // owns the permission, question or plan review.
                    let mut query = db.prepare_cached(
                        "SELECT t.id, s.id, t.name, p.id, p.name FROM session s
                         JOIN task t ON t.id=s.task_id JOIN repo r ON r.id=t.repo_id
                         JOIN project p ON p.id=r.project_id
                         WHERE s.id IN (SELECT value FROM json_each(?1))
                           AND s.archived_at IS NULL AND p.archived_at IS NULL
                         ORDER BY s.running_since, s.id LIMIT 65")?;
                    let mut rows = query.query([waiting])?;
                    while let Some(row) = rows.next()? {
                        requests.push(json!({"task":row.get::<_,i64>(0)?, "session":row.get::<_,i64>(1)?,
                            "name":row.get::<_,String>(2)?, "project":row.get::<_,i64>(3)?, "projectName":row.get::<_,String>(4)?}));
                    }
                }
                let more_requests = requests.len() > 64;
                requests.truncate(64);
                Ok(json!({"items":items,"pinned":pinned,"more":more,"requests":requests,"moreRequests":more_requests,"running":running}))
            })
            .await
    }

    /// The conversations of the goal that this task belongs to, its lead included.
    pub async fn team(&self, task: TaskId) -> Result<Vec<SessionId>> {
        self.store
            .read(move |db| {
                let mut query = db.prepare_cached(
                    "SELECT session_id FROM lead_member
                     WHERE lead_id=(SELECT lead_id FROM lead_member WHERE task_id=?1) LIMIT 65",
                )?;
                let rows = query.query_map([task.get()], |r| r.get(0).map(SessionId::from_row))?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .await
    }

    pub async fn read(&self, task: TaskId) -> Result<Goal> {
        self.store
            .read(move |db| {
                let plan: String =
                    db.query_row("SELECT plan FROM lead WHERE task_id=?1", [task.get()], |r| {
                        r.get(0)
                    })?;
                Ok(serde_json::from_str(&plan)?)
            })
            .await
    }

    pub async fn detail(&self, task: TaskId) -> Result<Value> {
        let mut goal = self.read(task).await?;
        let ids = goal.workers.iter().map(|w| w.session).chain([goal.session]).collect();
        let rows = self.sessions.rows(ids).await?;
        let live: Vec<_> = rows
            .iter()
            .map(|r| {
                json!({"session":r.id, "status":format!("{:?}",r.status).to_lowercase(),
                   "agent":r.selection.model.as_ref().unwrap_or(&r.harness), "harness":r.harness,
                   "doing":r.activity.as_ref().map(|a| &a.detail)})
            })
            .collect();
        if let Some(proof) = &mut goal.proof {
            proof.stale |=
                !self.clean(task, &goal.branch).await.is_ok_and(|tip| tip == proof.candidate);
        }
        let problem =
            self.store
                .read(move |db| {
                    Ok(db.query_row(
                "SELECT problem FROM lead_action WHERE task_id=?1 ORDER BY at DESC LIMIT 1",
                [task.get()],|r|r.get::<_,Option<String>>(0)).optional()?.flatten())
                })
                .await?;
        Ok(json!({"goal":goal,"live":live,"problem":problem}))
    }
}

fn bind(
    db: &Transaction<'_>,
    lead: i64,
    task: TaskId,
    session: SessionId,
    held: bool,
) -> store::Outcome<()> {
    let count = db
        .prepare_cached(
            "INSERT INTO lead_member(task_id,lead_id,session_id,held)
         SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM session WHERE id=?3 AND task_id=?1)
         ON CONFLICT(task_id) DO UPDATE SET held=excluded.held
         WHERE lead_id=excluded.lead_id AND session_id=excluded.session_id",
        )?
        .execute(params![task.get(), lead, session.get(), held])?;
    if count != 1 {
        return Err(stale().into());
    }
    Ok(())
}

impl Goal {
    fn card(&self) -> (Value, i64, i64) {
        let children: Vec<_> = self
            .workers
            .iter()
            .map(|w| json!({"task":w.task,"session":w.session,"name":w.name}))
            .collect();
        let (mut priority, mut asked) = (0, 0);
        let question=self.question.as_ref().map(|q| {
            let blocked=self.workers.iter().filter(|w| {
                q.choice.options.iter().any(|o|o.impacts.iter().any(|i|i.task==w.task))
            }).count();
            if !self.paused && !q.deferred {
                // The team is bounded to 64 workers, below the urgency weight.
                priority = 1 + blocked as i64 + i64::from(q.choice.urgent) * 100;
                asked=q.created;
            }
            json!({"id":q.id,"title":q.choice.title,"reason":q.choice.reason,"urgent":q.choice.urgent,
                "blocked":blocked,"created":q.created,"deferred":q.deferred})
        });
        let card = json!({"task":self.task,"session":self.session,"project":self.project,
            "next":self.next,"paused":self.paused,"children":children,"question":question,
            "done":self.workers.iter().filter(|w|w.finished()).count()});
        (card, priority, asked)
    }
}
