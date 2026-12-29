//! Bounded projections for the Inbox. The list never reads a transcript or starts an actor.
use super::ledger;
use crate::{Sessions, prompt};
use base::{Error, ProjectId, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use store::{Connection, OptionalExtension, Outcome, Row, params};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    pub project_id: Option<ProjectId>,
    pub before: Option<i64>,
    pub limit: Option<usize>,
    #[serde(default)]
    pub attention_only: bool,
}

impl Sessions {
    pub async fn inbox(&self, query: Query) -> Result<Value> {
        let n = query.limit.unwrap_or(40);
        if !(1..=80).contains(&n) || query.before.is_some_and(|id| id <= 0) {
            return Err(Error::invalid("Invalid Inbox page."));
        }
        self.0.store.read(move |db| page(db, query, n)).await
    }

    pub async fn inbox_detail(&self, id: i64, before: Option<i64>) -> Result<Value> {
        if id <= 0 || before.is_some_and(|id| id <= 0) {
            return Err(Error::invalid("Invalid Inbox address."));
        }
        self.0
            .store
            .read(move |db| {
                let item = summary(db, id)?;
                let (goal, brief): (String, String) = db.query_row("SELECT goal,brief FROM inbox_outcome WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
                let result = item["resultId"].as_i64().map(|rid| read_event(db, id, rid)).transpose()?;
                let mut list = db.prepare_cached(&format!("SELECT {EVENT} FROM inbox_event WHERE outcome_id=?1 AND id<?2 ORDER BY id DESC LIMIT 33"))?;
                let mut events = list.query_map(params![id, before.unwrap_or(i64::MAX)], from_event)?.collect::<Result<Vec<_>, _>>()?;
                let cursor = cursor(&mut events, 32);
                let decisions = decisions(db, id)?;
                Ok(json!({"outcome":item,"goal":goal,"brief":brief,"result":result,"events":events,"before":cursor,"decisions":decisions}))
            })
            .await
    }

    pub async fn inbox_receipt(&self, request: String) -> Result<Option<Value>> {
        prompt::check_id(&request)?;
        self.0
            .store
            .read(move |db| {
                let json: Option<String> = db
                    .query_row(
                        "SELECT receipt FROM inbox_operation WHERE actor=0 AND request_id=?1",
                        [request],
                        |r| r.get(0),
                    )
                    .optional()?;
                Ok(json.map(|s| serde_json::from_str(&s)).transpose()?)
            })
            .await
    }
}

fn page(db: &Connection, q: Query, n: usize) -> Outcome<Value> {
    let project = q.project_id.map(ProjectId::get);
    let mut list = db.prepare_cached(
        "SELECT o.id FROM inbox_outcome o LEFT JOIN project p ON p.id=o.project_id
         WHERE (?1 IS NULL OR o.project_id=?1) AND o.id<?2 AND p.archived_at IS NULL
           AND (?3=0 OR o.state='recovery' OR (o.state='ready' AND o.parent_id IS NULL) OR EXISTS
                (SELECT 1 FROM inbox_decision d WHERE d.outcome_id=o.id AND d.answer_id IS NULL AND d.superseded=0))
         ORDER BY o.id DESC LIMIT ?4",
    )?;
    let ids = list.query_map(
        params![project, q.before.unwrap_or(i64::MAX), q.attention_only, (n + 1) as i64],
        |r| r.get(0),
    )?;
    let mut items = ids.map(|id| summary(db, id?)).collect::<Outcome<Vec<_>>>()?;
    let before = cursor(&mut items, n);
    let (attention, ready): (i64, i64) = db.query_row(
        "SELECT count(*) FILTER(WHERE o.state='recovery' OR EXISTS(SELECT 1 FROM inbox_decision d
                   WHERE d.outcome_id=o.id AND d.answer_id IS NULL AND d.superseded=0)),
                count(*) FILTER(WHERE o.state='ready' AND o.parent_id IS NULL)
         FROM inbox_outcome o LEFT JOIN project p ON p.id=o.project_id
         WHERE (?1 IS NULL OR o.project_id=?1) AND p.archived_at IS NULL",
        [project],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut page = json!({"items":items,"before":before,"attention":attention,"ready":ready,
        "mainReady":super::commands::main_host(db)?.is_some()});
    let role = if project.is_some() { "lead" } else { "main" };
    if let Some(id) = db
        .query_row(
            "SELECT o.id FROM inbox_outcome o LEFT JOIN project p ON p.id=o.project_id
            WHERE o.project_id IS ?1 AND o.role=?2 AND o.state<>'stopped' AND p.archived_at IS NULL ORDER BY o.id DESC LIMIT 1",
            params![project, role],
            |r| r.get(0),
        )
        .optional()?
    {
        page[role] = summary(db, id)?;
    }
    Ok(page)
}

fn cursor(items: &mut Vec<Value>, limit: usize) -> Option<i64> {
    if items.len() <= limit {
        return None;
    }
    items.truncate(limit);
    items.last()?["id"].as_i64()
}

fn summary(db: &Connection, id: i64) -> Outcome<Value> {
    let decisions = ledger::open_decisions(db, id)?;
    Ok(db
        .prepare_cached(
            "SELECT o.project_id,coalesce(p.name,'Main'),o.task_id,o.owner_id,coalesce(s.name,'Former owner'),
          o.role,o.parent_id,o.title,coalesce((SELECT question FROM inbox_decision WHERE outcome_id=o.id
          AND answer_id IS NULL AND superseded=0 ORDER BY event_id LIMIT 1),o.headline),
          o.state,o.priority,EXISTS(SELECT 1 FROM inbox_delivery d WHERE d.outcome_id=o.id AND d.state IN ('sending','accepted')),
          o.result_id,o.generation,o.revision,o.updated_at
         FROM inbox_outcome o LEFT JOIN project p ON p.id=o.project_id LEFT JOIN session s ON s.id=o.owner_id WHERE o.id=?1",
        )?
        .query_row([id], |r| {
            Ok(json!({
                "id":id,"projectId":r.get::<_,Option<i64>>(0)?,"project":r.get::<_,String>(1)?,
                "taskId":r.get::<_,i64>(2)?,"ownerId":r.get::<_,i64>(3)?,"owner":r.get::<_,String>(4)?,
                "role":r.get::<_,String>(5)?,"parentId":r.get::<_,Option<i64>>(6)?,"title":r.get::<_,String>(7)?,
                "headline":r.get::<_,String>(8)?,"state":r.get::<_,String>(9)?,"priority":r.get::<_,bool>(10)?,
                "running":r.get::<_,bool>(11)?,"decisions":decisions,"resultId":r.get::<_,Option<i64>>(12)?,
                "generation":r.get::<_,i64>(13)?,"revision":r.get::<_,i64>(14)?,"updatedAt":r.get::<_,i64>(15)?,
            }))
        })?)
}

pub(super) fn decisions(db: &Connection, id: i64) -> Outcome<Vec<Value>> {
    let mut stmt = db.prepare_cached(
        "SELECT event_id,question,choices,recommendation,affected FROM inbox_decision
        WHERE outcome_id=?1 AND answer_id IS NULL AND superseded=0 ORDER BY event_id LIMIT 8",
    )?;
    let rows = stmt.query_map([id], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
        ))
    })?;
    rows.map(|row| {
        let (id, question, raw, recommendation, affected) = row?;
        let choices: Vec<String> = serde_json::from_str(&raw)?;
        Ok(json!({"id":id,"question":question,"choices":choices,"recommendation":recommendation,"affected":affected}))
    })
    .collect()
}

const EVENT: &str = "id,kind,text,author_id,revision,at,source_id,evidence,gaps,candidate,stale";
fn read_event(db: &Connection, id: i64, event: i64) -> Outcome<Value> {
    Ok(db.query_row(
        &format!("SELECT {EVENT} FROM inbox_event WHERE outcome_id=?1 AND id=?2"),
        params![id, event],
        from_event,
    )?)
}
fn from_event(r: &Row<'_>) -> store::rusqlite::Result<Value> {
    Ok(json!({
        "id":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,"text":r.get::<_,String>(2)?,
        "authorId":r.get::<_,Option<i64>>(3)?,"revision":r.get::<_,i64>(4)?,"at":r.get::<_,i64>(5)?,
        "sourceId":r.get::<_,Option<i64>>(6)?,"evidence":r.get::<_,Option<String>>(7)?,
        "gaps":r.get::<_,Option<String>>(8)?,"candidate":r.get::<_,Option<String>>(9)?,"stale":r.get::<_,bool>(10)?,
    }))
}
