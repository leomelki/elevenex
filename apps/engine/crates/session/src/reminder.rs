//! What the engine tells an agent by itself, because work it did is not delivered.
//!
//! Said once. The prompt is the record: its id follows from what it is about, and its row
//! outlives a restart. So the same thing is never said twice, and one that never reached the
//! agent leaves no row and was not said. It gives way to everything else a conversation has to
//! do, because the end of that turn looks again.
//!
//! It names its sender, so nobody takes it for a message of the person, and it is never an
//! approval.

use crate::{
    Envelope, Guidance, Origin, Purpose, Queued, Sender, ledger,
    prompt::{self, NewPrompt, derived_id},
};
use base::{Result, SessionId};
use std::sync::Arc;
use store::{OptionalExtension, Outcome, Transaction};

const NAME: &str = "Elevenex";
/// How the text of every reminder begins, and of nothing else that the engine writes.
const BEGINS: &str = "<elevenex-from ";

/// `about` names the state it is about, wherever the engine finds that again.
pub(crate) fn compose(session: SessionId, about: &[&str], text: String) -> Result<NewPrompt> {
    let id = derived_id(std::iter::once("reminder").chain(about.iter().copied()));
    let from = Sender {
        session,
        task: None,
        title: Some(NAME.into()),
        harness: NAME.to_lowercase(),
        model: None,
        effort: None,
        purpose: Purpose::Message,
        id: id.to_string(),
    };
    let guidance = Guidance {
        message: "Elevenex itself reminds you, once. This is not the person and approves nothing."
            .into(),
        ..Guidance::default()
    };
    let text = Envelope { text, from: Some(from), ..Envelope::default() }.encode(&guidance);
    NewPrompt::news(session, id, text)
}

pub(crate) fn is(prompt: &Queued) -> bool {
    prompt.origin == Origin::Engine && prompt.text.starts_with(BEGINS)
}

/// Whether this was said before, as far as anybody can tell.
pub(crate) fn said(db: &Transaction<'_>, new: &NewPrompt) -> Outcome<bool> {
    Ok(prompt::receipt(db, &new.queued.id)?.is_some())
}

/// Whether what a conversation was given is over with a turn that ended well.
pub(crate) enum End {
    Over,
    /// It goes on by itself.
    Later,
    /// A worker that did not hand in is told so, and goes on with that.
    Told(Arc<Queued>),
}

/// A conversation has ended its turn with nothing else to do but, if it `goes_on`, prompts that
/// wait. As long as the ticket of a worker is open, its lead hears only of the last turn.
pub(crate) fn hand_in(db: &Transaction<'_>, worker: SessionId, goes_on: bool) -> Outcome<End> {
    // Most conversations have no goal, and every turn of them ends here.
    let works = "SELECT EXISTS(SELECT 1 FROM lead_member
                 WHERE session_id=?1 AND task_id!=lead_id AND held=0)";
    if !db.prepare_cached(works)?.query_row([worker.get()], |row| row.get(0))? {
        return Ok(End::Over);
    }
    // The assignment has to have reached the agent: a new ticket is saved a moment earlier.
    let due = db
        .prepare_cached(
            "SELECT json_extract(w.value,'$.ticket'), json_extract(w.value,'$.role')
             FROM lead_member m JOIN lead l ON l.task_id=m.lead_id, json_each(l.plan,'$.workers') w
             WHERE m.session_id=?1 AND json_extract(l.plan,'$.closed') IS NULL
               AND coalesce(json_extract(l.plan,'$.paused'),0)=0
               AND json_extract(w.value,'$.session')=?1
               AND json_extract(w.value,'$.state')='assigned'
               AND EXISTS(SELECT 1 FROM delegation d WHERE d.child_id=?1
                 AND d.request_id=json_extract(w.value,'$.ticket') AND d.state!='starting')",
        )?
        .query_row([worker.get()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .optional()?;
    let Some((ticket, role)) = due else { return Ok(End::Over) };
    if goes_on {
        return Ok(End::Later);
    }
    let how = match role.as_deref() {
        Some("verifier") => "status checked with one observation per criterion",
        Some("investigator") => "status ready with what you found",
        _ => "status ready and the exact relative files you changed",
    };
    let text = format!(
        "You ended without handing in, so nothing of it is committed and the lead cannot go on. \
         Finish what is missing, then call the tool worker_report now: ticket {ticket}, {how}, \
         or status blocked with what stops you. A written reply does not replace it."
    );
    let new = compose(worker, &["hand-in", &ticket], text)?;
    if said(db, &new)? {
        return Ok(End::Over);
    }
    new.insert(db, worker)?;
    ledger::reopen(db, worker, &ticket)?;
    Ok(End::Told(Arc::new(new.queued)))
}

/// It never reached the agent and is not waited for any more, so it was not said.
pub(crate) fn unsay(db: &Transaction<'_>, id: &str) -> Outcome<()> {
    db.prepare_cached("DELETE FROM prompt WHERE id=?1 AND origin='engine' AND state='queued'")?
        .execute([id])?;
    Ok(())
}

/// After a restart: what still waited was not said, and what was on its way is never said again
/// and is nothing a person has to look after.
pub(crate) fn settle(db: &Transaction<'_>) -> Outcome<()> {
    let ours = format!(
        "origin='engine' AND body IS NOT NULL
         AND substr(json_extract(body,'$.text'),1,{})='{BEGINS}'",
        BEGINS.len()
    );
    db.execute(&format!("DELETE FROM prompt WHERE state='queued' AND {ours}"), [])?;
    db.execute(
        &format!(
            "UPDATE prompt SET state=CASE state WHEN 'accepted' THEN state ELSE 'unconfirmed' END,
                    body=NULL, settled_at=?1 WHERE {ours}"
        ),
        [base::Millis::now().0],
    )?;
    Ok(())
}
