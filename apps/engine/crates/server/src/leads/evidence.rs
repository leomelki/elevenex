use super::{Leads, model::*};
use base::{Error, Millis, Result};

/// How a step begins that only looks at files.
const READS: [&str; 24] = [
    "git",
    "cat",
    "type",
    "get-content",
    "gc",
    "rg",
    "grep",
    "findstr",
    "select-string",
    "ls",
    "dir",
    "get-childitem",
    "head",
    "tail",
    "sed",
    "diff",
    "read",
    "reading",
    "inspected",
    "reviewed",
    "static",
    "none",
    "nothing",
    "no",
];

impl Finding {
    /// Whether it names more than looking at files. An agent that only read says so here, since
    /// it is asked for the command.
    fn has_run(&self) -> bool {
        let ran = self.ran.as_deref().unwrap_or_default().to_lowercase();
        let steps = ran.split([';', '|', '&', ',', '\n']).flat_map(|part| part.split(" and "));
        let mut firsts = steps.filter_map(|step| {
            step.split_whitespace().next().map(|word| word.trim_matches(['`', '"', '\'', '(']))
        });
        firsts.any(|first| !first.is_empty() && !READS.contains(&first))
    }
}

impl Evidence {
    /// What was run, as its lead and a person read it.
    pub(super) fn runs(&self) -> Option<String> {
        let mut runs: Vec<_> =
            self.checks.iter().filter_map(|check| check.ran.as_deref()).collect();
        runs.retain(|ran| !ran.trim().is_empty());
        runs.dedup();
        (!runs.is_empty()).then(|| format!("Ran: {}", runs.join("; ")))
    }
}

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
        // One that says how the page looks may well read what another check has built.
        let passed = || (1..).zip(&evidence.checks).filter(|(_, c)| c.verdict == Verdict::Passed);
        let has_run = passed().any(|(_, check)| check.has_run());
        let silent = |check: &Finding| check.ran.as_ref().is_none_or(|ran| ran.trim().is_empty());
        let read: Vec<_> = passed()
            .filter(|(_, check)| !has_run || silent(check))
            .map(|(at, _)| at.to_string())
            .collect();
        if !read.is_empty() && self.coordination.insist(&worker.ticket) {
            return Err(Error::invalid(format!(
                "Check {} is passed from reading alone. Run it now, such as the tests of the repository or the changed page, and name that in ran, also if your brief asks for less. Only if nothing of it can run, like a text, report the same again.",
                read.join(" and ")
            ))
            .code("nothing-ran"));
        }
        if evidence.open.len() > 6 {
            return Err(Error::invalid("Keep at most six material open points."));
        }
        let mut attempts = Vec::new();
        for check in &evidence.checks {
            match &check.proof {
                Some(Visual::Count { items, value, .. }) => {
                    if items.len() > 48 || (!items.is_empty() && *value as usize != items.len()) {
                        return Err(Error::invalid(
                            "List all counted items (up to 48), or omit items.",
                        ));
                    }
                }
                Some(Visual::Shots { shots }) => {
                    if !(1..=4).contains(&shots.len()) {
                        return Err(Error::invalid("Use 1–4 saved screenshots per check."));
                    }
                    for shot in shots {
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
                Some(Visual::Change { .. }) | None => {}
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looking_at_files_is_not_running_them() {
        let has_run = |ran: Option<&str>| {
            let check = Finding {
                criterion: "Works".into(),
                verdict: Verdict::Passed,
                observation: "Yes".into(),
                proof: None,
                ran: ran.map(Into::into),
            };
            check.has_run()
        };
        for ran in [
            "powershell -File test.ps1",
            "git diff; npm test",
            "Opened the page at 1280 px",
            "cat a.txt | node check.js",
        ] {
            assert!(has_run(Some(ran)), "{ran}");
        }
        for ran in [
            None,
            Some(" "),
            Some("git show <candidate>:style.css; read only"),
            Some("`git diff` and rg button"),
            Some("Inspected style.css"),
        ] {
            assert!(!has_run(ran), "{ran:?}");
        }
    }
}
