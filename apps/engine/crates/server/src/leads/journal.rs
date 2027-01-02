use super::{Leads, model::*};
use base::{Error, Kind, Millis, Result, SessionId, TaskId, Topic, digest_hex};
use serde_json::{Value, json};
use store::{OptionalExtension, Transaction, params};

/// In place of a digest: the request was refused and changed nothing, so it is free again.
const REFUSED: &str = "refused";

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
        self.remind_leads();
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
        self.sessions
            .goal_membership(session)
            .await?
            .map(|(lead, _)| lead)
            .ok_or_else(|| Error::forbidden("This session has no goal assignment."))
    }

    pub async fn claim(
        &self,
        request: Request,
        key: String,
        caller: Option<SessionId>,
    ) -> Result<Claim> {
        let digest = digest_hex([serde_json::to_vec(&request)?.as_slice()]);
        let task = request.task.get();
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
                if previous.as_ref().is_some_and(|(saved, ..)| caller.is_some() && saved == REFUSED) {
                    db.execute("DELETE FROM lead_action WHERE request=?1", [&key])?;
                } else if let Some((saved, result, problem)) = previous {
                    if saved != digest {
                        return Err(Error::invalid(
                            "This requestId belongs to an earlier call with other arguments. Use a new one for this call.",
                        )
                        .into());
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
                let revision = current.as_ref().map_or(0, |row| row.0);
                let goal: Option<Box<Goal>> =
                    current.map(|(_, text)| serde_json::from_str(&text)).transpose()?;
                if goal.as_ref().map_or(request.revision != 0, |g| !request.current(g, caller)) {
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
                Ok(Claim::Latest(goal))
            })
            .await
    }

    /// The plan, leases and assignment ticket exist together before the agent can act.
    pub async fn record(&self, goal: &Goal, key: String, added: Option<TaskId>) -> Result<()> {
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
            for repo in goal.others() {
                reserve(db,id,repo.task)?;
            }
            if let Some(task) = added {
                db.execute(
                    "UPDATE lead_reply SET tasks=json_insert(tasks,'$[#]',?2)
                     WHERE prompt=(SELECT prompt FROM lead_reply WHERE lead_id=?1 AND state='replying'
                       ORDER BY created DESC, rowid DESC LIMIT 1)", params![id,task.get()])?;
            }
            for w in &goal.workers {
                if w.changed==goal.revision || goal.paused {
                    bind(db,id,w.task,w.session,goal.paused || w.state!=State::Assigned)?;
                    for task in w.pins.iter().filter_map(|pin| pin.task) {
                        reserve(db,id,task)?;
                    }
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
        // A clear no, and nothing in the plan: an agent corrects its call and repeats it, often
        // with the same id. What is made for a request has that id too, so it is not made twice.
        let refused = outcome.as_ref().err().is_some_and(|error| {
            let clear = [Kind::Invalid, Kind::Forbidden, Kind::NotFound, Kind::Conflict];
            clear.contains(&error.kind())
        });
        self.store
            .write(move |db| {
                db.execute(
                    "UPDATE lead_action SET result=?2, problem=?3,
                            digest=CASE WHEN ?4 AND plan IS NULL THEN ?5 ELSE digest END
                     WHERE request=?1",
                    params![key, result, problem, refused, REFUSED],
                )?;
                Ok(())
            })
            .await?;
        self.bus.publish(Topic::Lead(task));
        Ok(())
    }

    /// The conversations of the goal that this task belongs to, its lead included. Not those
    /// that only came with a checkout of another repository.
    pub async fn team(&self, task: TaskId) -> Result<Vec<SessionId>> {
        self.store
            .read(move |db| {
                let mut query = db.prepare_cached(
                    "WITH plan AS (SELECT plan FROM lead
                       WHERE task_id=(SELECT lead_id FROM lead_member WHERE task_id=?1))
                     SELECT json_extract(plan,'$.session') FROM plan UNION ALL
                     SELECT json_extract(w.value,'$.session') FROM plan, json_each(plan,'$.workers') w
                     LIMIT 65",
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
        let current = match &goal.proof {
            Some(proof) => {
                goal.is_proven_by(proof) && self.standing(&goal).await.is_ok_and(|same| same)
            }
            None => false,
        };
        if let Some(proof) = &mut goal.proof {
            proof.stale = !current;
        }
        let publishing = current
            && goal.closed.is_none()
            && goal.proof.as_ref().is_some_and(|proof| proof.accepted);
        let remotes = self.destinations(&goal, publishing).await;
        let (problem, talks, started) =
            self.store
                .read(move |db| {
                    let problem = db.query_row(
                        "SELECT problem FROM lead_action WHERE task_id=?1 ORDER BY at DESC LIMIT 1",
                        [task.get()],
                        |r| r.get::<_,Option<String>>(0),
                    ).optional()?.flatten();
                    let ids = rows.iter().map(|r| r.id).collect::<Vec<_>>();
                    Ok((
                        problem,
                        super::replies::talks(db, task.get(), false)?,
                        super::replies::started(db, &ids)?,
                    ))
                })
                .await?;
        let mut detail = json!({"live":live,"problem":problem,"talks":talks,"started":started,
            "remote":remotes.first().and_then(|(_, remote)| remote.as_ref())});
        if !goal.repos.is_empty() {
            detail["remotes"] = remotes
                .iter()
                .skip(1)
                .map(|(root, remote)| json!({"repo":root.repo,"remote":remote}))
                .collect();
        }
        detail["goal"] = json!(goal);
        Ok(detail)
    }
}

/// A checkout nobody writes to but the engine. It is fenced by the conversation that came
/// with it, which is never used.
fn reserve(db: &Transaction<'_>, lead: i64, task: TaskId) -> store::Outcome<()> {
    db.prepare_cached(
        "INSERT INTO lead_member(task_id,lead_id,session_id,held)
         SELECT ?1,?2,id,1 FROM session WHERE task_id=?1 ORDER BY id LIMIT 1
         ON CONFLICT(task_id) DO NOTHING",
    )?
    .execute([task.get(), lead])?;
    let ours: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM lead_member WHERE task_id=?1 AND lead_id=?2)",
        [task.get(), lead],
        |row| row.get(0),
    )?;
    if ours { Ok(()) } else { Err(stale().into()) }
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
