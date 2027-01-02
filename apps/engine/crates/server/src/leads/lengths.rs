//! How long each line may be that a person reads at a glance.
//!
//! Checked before a request is claimed, and all of it at once: an agent that is told of one
//! line at a time needs a call for each. What is refused here has changed nothing, so the same
//! requestId can be used for the shorter one.

use super::model::*;
use base::{Error, Result};

#[derive(Default)]
struct Lines {
    long: Vec<String>,
    /// Empty, or more than one line.
    wrong: Vec<String>,
}

impl Lines {
    fn line(&mut self, field: impl Into<String>, text: &str, max: usize) {
        let (field, length) = (field.into(), text.chars().count());
        if length > max {
            self.long.push(format!("{field} has {length} of {max} characters"));
        } else if text.trim().is_empty() || text.chars().any(char::is_control) {
            self.wrong.push(field);
        }
    }
    fn optional(&mut self, field: &str, text: &str, max: usize) {
        if !text.is_empty() {
            self.line(field, text, max);
        }
    }

    fn done(self) -> Result<()> {
        let mut said = Vec::new();
        if !self.long.is_empty() {
            said.push(format!("Too long: {}.", self.long.join(", ")));
        }
        if !self.wrong.is_empty() {
            said.push(format!("Needs one line of text: {}.", self.wrong.join(", ")));
        }
        if said.is_empty() {
            return Ok(());
        }
        Err(Error::invalid(format!(
            "{} Nothing was changed. Correct all and call again.",
            said.join(" ")
        ))
        .code("line-length"))
    }
}

impl Command {
    pub(super) fn check_lines(&self) -> Result<()> {
        let mut lines = Lines::default();
        match self {
            Self::Plan { summary, next, criteria, title } => {
                lines.line("summary", summary, 60);
                lines.line("next", next, 60);
                for (at, criterion) in criteria.iter().enumerate() {
                    lines.line(format!("outcome {}", at + 1), criterion, OUTCOME);
                }
                if let Some(title) = title {
                    lines.line("title", title, TITLE);
                }
            }
            Self::Add { name, group, why, .. } => {
                lines.line("name", name, OUTCOME);
                lines.line("group", group, 32);
                if let Some(why) = why {
                    lines.line("why", why, 60);
                }
            }
            Self::Question { choice } => choice.lines(&mut lines),
            Self::Report { evidence: Some(evidence), .. } => evidence.lines(&mut lines),
            _ => {}
        }
        lines.done()
    }
}

impl Choice {
    fn lines(&self, lines: &mut Lines) {
        lines.line("title", &self.title, 80);
        lines.line("reason", &self.reason, 180);
        lines.line("waiting", &self.waiting, 100);
        lines.line("continues", &self.continues, 100);
        for (at, measure) in self.measures.iter().enumerate() {
            lines.line(format!("measure {}", at + 1), measure, 32);
        }
        for (at, option) in (1..).zip(&self.options) {
            lines.line(format!("title of option {at}"), &option.title, 40);
            lines.line(format!("risk of option {at}"), &option.risk, 100);
            for (value, text) in (1..).zip(&option.values) {
                lines.line(format!("value {value} of option {at}"), text, 40);
            }
        }
    }
}

impl Evidence {
    fn lines(&self, lines: &mut Lines) {
        lines.optional("headline", &self.headline, 60);
        for (at, point) in (1..).zip(&self.open) {
            lines.line(format!("open point {at}"), &point.text, 50);
        }
        for (field, text) in [("gaps", &self.gaps), ("risk", &self.risk), ("undo", &self.undo)] {
            lines.optional(field, text, 50);
        }
        for (at, check) in (1..).zip(&self.checks) {
            lines.line(format!("observation {at}"), &check.observation, 120);
            lines.optional(&format!("ran {at}"), check.ran.as_deref().unwrap_or_default(), 120);
            match &check.proof {
                Some(Visual::Count { unit, items, .. }) => {
                    lines.line(format!("unit of check {at}"), unit, 20);
                    for name in items {
                        lines.line(format!("an item of check {at}"), name, 32);
                    }
                }
                Some(Visual::Change { unit, .. }) => {
                    lines.line(format!("unit of check {at}"), unit, 20);
                }
                Some(Visual::Shots { shots }) => {
                    for shot in shots {
                        lines.line(format!("a label of check {at}"), &shot.label, 32);
                        lines.line(format!("an image id of check {at}"), &shot.id, 128);
                    }
                }
                None => {}
            }
        }
    }
}
