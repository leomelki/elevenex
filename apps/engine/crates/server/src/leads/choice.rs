use super::{Leads, model::*};
use base::{Error, Millis, Result};

impl Goal {
    pub fn propose(&mut self, choice: Choice) -> Result<()> {
        if self.question.is_some() {
            return Err(Error::conflict("A decision is already open. Continue independent work."));
        }
        short("Question", &choice.title, 80)?;
        short("Reason", &choice.reason, 180)?;
        check(&choice.evidence, 900)?;
        short("Waiting work", &choice.waiting, 100)?;
        short("Continuing work", &choice.continues, 100)?;
        lines(&choice.measures, 6)?;
        for measure in &choice.measures {
            short("Measure", measure, 32)?;
        }
        if !(2..=4).contains(&choice.options.len()) || choice.recommend >= choice.options.len() {
            return Err(Error::invalid("Offer 2–4 options and a valid recommendation."));
        }
        let known = -1..choice.options.len() as i32;
        if !(choice.better.is_empty() || choice.better.len() == choice.measures.len())
            || choice.better.iter().any(|index| !known.contains(index))
        {
            return Err(Error::invalid(
                "Name the better option for every measure in order, or -1 where none is.",
            ));
        }
        for option in &choice.options {
            short("Option title", &option.title, 40)?;
            short("Option risk", &option.risk, 100)?;
            lines(&option.values, 6)?;
            for value in &option.values {
                short("Option value", value, 40)?;
            }
            if option.values.len() != choice.measures.len() || option.impacts.len() > 12 {
                return Err(Error::invalid(
                    "Compare the same measures and identify up to 12 affected tasks.",
                ));
            }
            for (i, impact) in option.impacts.iter().enumerate() {
                check(&impact.brief, 1200)?;
                if option.impacts[..i].iter().any(|p| p.task == impact.task)
                    || self.worker(impact.task)?.finished()
                    || self.worker(impact.task)?.state == State::Held
                {
                    return Err(Error::conflict(
                        "Each affected task must be distinct and under the lead’s control.",
                    ));
                }
            }
        }
        self.moment(MomentKind::Asked, choice.title.clone(), None);
        self.question =
            Some(Question { id: base::uuid(), created: Millis::now().0, deferred: false, choice });
        Ok(())
    }
}

impl Leads {
    async fn revise(&self, goal: &mut Goal, impacts: &[Impact]) -> Result<Vec<Impact>> {
        let mut previous = Vec::new();
        for change in impacts {
            let w = goal.worker(change.task)?;
            if w.state == State::Held || w.finished() {
                return Err(stale());
            }
            previous.push(Impact { task: w.task, brief: w.brief.clone() });
        }
        for change in impacts {
            self.stop(change.task).await?;
            let w = goal.change(change.task)?;
            w.brief = change.brief.clone();
            w.state = State::Planned;
            w.tip = None;
            w.note = "Brief changed · ready to reassign".into();
        }
        if !impacts.is_empty() {
            goal.invalidate();
        }
        Ok(previous)
    }

    pub async fn decide(&self, goal: &mut Goal, id: String, answer: Answer) -> Result<String> {
        let question = goal.asking(&id)?.clone();
        let choice = &question.choice;
        let selected = match answer {
            Answer::Option { index, note } => {
                let option = choice.options.get(index).ok_or_else(stale)?;
                if !note.is_empty() {
                    check(&note, 4000)?;
                }
                let previous = self.revise(goal, &option.impacts).await?;
                let chosen = option.title.clone();
                goal.undo = Some(Undo { question: question.clone(), previous, chosen });
                if note.trim().is_empty() {
                    option.title.clone()
                } else {
                    format!("{}\n\n{}", option.title, note.trim())
                }
            }
            Answer::Custom { text } => {
                check(&text, 4000)?;
                text
            }
            Answer::Delegate if choice.delegable => {
                "Choose the reversible approach yourself and explain it.".to_owned()
            }
            _ => return Err(Error::forbidden("This decision belongs to the person.")),
        };
        let message = format!("{}\n\n{selected}", choice.title);
        goal.question = None;
        goal.moment(MomentKind::Decided, format!("Chose {}", selected.replace("\n\n", ". ")), None);
        Ok(message)
    }

    pub async fn undo(&self, goal: &mut Goal) -> Result<String> {
        let undo = goal.undo.take().ok_or_else(stale)?;
        self.revise(goal, &undo.previous).await?;
        goal.question = Some(undo.question);
        let text = "Reopened the choice and restored the previous briefs. The affected tasks are paused and their edits are preserved.";
        goal.moment(MomentKind::Asked, "Reopened the choice".into(), None);
        Ok(text.into())
    }
}
