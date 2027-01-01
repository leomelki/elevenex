use super::{Leads, model::*};
use base::{Error, Millis, Result};

impl Leads {
    /// The report belongs to the verifier, to a clean snapshot, and to exactly
    /// the checks the person will see. Never carry a pass forward across tips.
    /// It is about every repository of the goal, whichever its own snapshot is of.
    pub(super) async fn verify(
        &self,
        goal: &Goal,
        worker: &Worker,
        evidence: Evidence,
    ) -> Result<Proof> {
        let root = goal.root(worker.repo)?;
        if evidence.candidate != worker.base
            || evidence.candidate != root.candidate
            || self.clean(worker.task, "").await? != evidence.candidate
            || !self.pinned(goal, worker).await?
        {
            return Err(Error::conflict(
                "The candidate changed. Ask the lead for a fresh snapshot.",
            )
            .code("stale-candidate"));
        }
        for pin in &worker.pins {
            if let Some(task) = pin.task
                && !self.clean(task, "").await.is_ok_and(|tip| tip == pin.candidate)
            {
                return Err(Error::conflict(format!(
                    "Your copy of {} has changes, so the result may not be about its candidate. Restore it and check again.",
                    pin.name
                ))
                .code("dirty-candidate"));
            }
        }
        if goal.criteria.is_empty()
            || !evidence.checks.iter().map(|c| &c.criterion).eq(goal.criteria.iter())
        {
            return Err(Error::invalid("Copy every acceptance criterion exactly, in order."));
        }
        if !evidence.headline.is_empty() {
            short("Headline", &evidence.headline, 60)?;
        }
        if evidence.open.len() > 6 {
            return Err(Error::invalid("Keep at most six material open points."));
        }
        for item in &evidence.open {
            short("Open point", &item.text, 50)?;
        }
        for field in [&evidence.gaps, &evidence.risk, &evidence.undo] {
            if !field.is_empty() {
                short("Open point", field, 50)?;
            }
        }
        let mut attempts = Vec::new();
        for (index, check) in evidence.checks.iter().enumerate() {
            short(&format!("Check {} · observation", index + 1), &check.observation, 120)?;
            match &check.proof {
                Some(Visual::Count { unit, items, value }) => {
                    short("Unit", unit, 20)?;
                    if items.len() > 48 || (!items.is_empty() && *value as usize != items.len()) {
                        return Err(Error::invalid(
                            "List all counted items (up to 48), or omit items.",
                        ));
                    }
                    for name in items {
                        short("Counted item", name, 32)?;
                    }
                }
                Some(Visual::Change { unit, .. }) => short("Unit", unit, 20)?,
                Some(Visual::Shots { shots }) => {
                    if !(1..=4).contains(&shots.len()) {
                        return Err(Error::invalid("Use 1–4 saved screenshots per check."));
                    }
                    for shot in shots {
                        short("Image label", &shot.label, 32)?;
                        short("Image ID", &shot.id, 128)?;
                        let file =
                            self.artefacts.find(worker.task, &shot.id, Some(shot.version)).await?;
                        if file.session_id != Some(worker.session)
                            || file.format != files::Format::Image
                        {
                            return Err(Error::invalid(
                                "Use image artefacts saved in this verifier session.",
                            ));
                        }
                    }
                }
                None => {}
            }
            let tries = goal.proof.as_ref().and_then(|previous| {
                let at = previous.checks.iter().position(|c| c.criterion == check.criterion)?;
                let retry = previous.checks[at].verdict != Verdict::Passed;
                Some(previous.attempts.get(at).copied().unwrap_or(1) + u32::from(retry))
            });
            attempts.push(tries.unwrap_or(1));
        }
        Ok(Proof {
            task: worker.task,
            session: worker.session,
            candidate: goal.candidate.clone(),
            candidates: goal
                .others()
                .iter()
                .map(|other| Candidate { repo: other.repo, candidate: other.candidate.clone() })
                .collect(),
            checker: worker.agent.clone(),
            checks: evidence.checks,
            open: evidence.open,
            headline: evidence.headline,
            checked_at: Millis::now().0,
            attempts,
            gaps: evidence.gaps,
            risk: evidence.risk,
            undo: evidence.undo,
            stale: false,
            accepted: false,
            result: None,
        })
    }
}
