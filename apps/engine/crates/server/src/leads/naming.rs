//! What a goal is called: the beginning of the message it started with, until its lead or a
//! person finds something better. A name that a person gave always stays.

use super::{Leads, model::*};
use base::{Millis, Result, Topic};
use store::params;

/// Where desktops cut the first line of a message, in the middle of a word, when they name a
/// goal themselves.
const CUT: usize = 76;
/// What a goal is called whose message has no text.
const UNNAMED: [&str; 2] = ["New goal", "New task"];

/// Without what marks a heading or a list, and on one line for sure.
fn plain(line: &str) -> String {
    let line = line.trim_start_matches(|c: char| c.is_whitespace() || "#*->".contains(c));
    let line: String = line.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    line.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn first_line(text: &str) -> String {
    text.lines().map(plain).find(|line| !line.is_empty()).unwrap_or_default()
}

/// At most `max` characters. What does not fit ends with a word and an ellipsis.
pub(super) fn cut(line: &str, max: usize) -> String {
    if line.chars().count() <= max {
        return line.to_owned();
    }
    let kept: String = line.chars().take(max - 1).collect();
    let goes_on = line.chars().nth(max - 1).is_some_and(|next| !next.is_whitespace());
    // At the end of a word, unless that is nearly all of it.
    let words = kept.rsplit_once(' ').filter(|_| goes_on).map(|(words, _)| words);
    let words = words.filter(|words| words.len() > kept.len() / 2).unwrap_or(&kept);
    format!("{}…", words.trim_end_matches([',', '.', ':', ';', ' ']))
}

/// What a commit does, from the first line of its message: without the kind of change in front.
pub(super) fn subject(message: &str) -> String {
    let line = first_line(message);
    let text = match line.split_once(": ") {
        Some((kind, text)) if is_kind(kind) => text.trim_start(),
        _ => &line,
    };
    let mut letters = text.chars();
    letters.next().map(|first| first.to_uppercase().chain(letters).collect()).unwrap_or_default()
}

/// `feat`, `fix(page)` or `refactor!`.
fn is_kind(text: &str) -> bool {
    let text = text.strip_suffix('!').unwrap_or(text);
    let kind = match text.split_once('(') {
        Some((kind, scope)) if scope.ends_with(')') => kind,
        Some(_) => return false,
        None => text,
    };
    !kind.is_empty() && kind.chars().all(|c| c.is_ascii_lowercase())
}

/// Whether a goal is still called what the start of its message made of it.
fn is_automatic(name: &str, brief: &str) -> bool {
    let (name, line) = (plain(name), first_line(brief));
    if UNNAMED.contains(&&*name) {
        return true;
    }
    let start = name.strip_suffix('…').unwrap_or(&name);
    let whole = name == line;
    // A space at the cut is gone.
    let cut = start.len() < name.len() || name.chars().count() + 1 >= CUT;
    !line.is_empty() && (whole || cut && line.starts_with(start))
}

/// The same name, cut where a word ends. `None` if it reads well or is not ours.
fn tidied(name: &str, brief: &str) -> Option<String> {
    let line = first_line(brief);
    let broken = is_automatic(name, brief) && !name.ends_with('…') && plain(name) != line;
    (broken && !line.is_empty()).then(|| cut(&line, CUT))
}

impl Leads {
    /// Older desktops cut a name where the room ends.
    pub(super) async fn tidy_name(&self, goal: &mut Goal) {
        if let Some(name) = tidied(&goal.title, &goal.brief) {
            self.call_it(goal, name).await;
        }
    }

    /// Give the goal this name unless somebody has given it one. A goal without a better name
    /// works as well, so a failure is only noted.
    pub(super) async fn call_it(&self, goal: &mut Goal, name: String) {
        if name.is_empty() || name == goal.title || !is_automatic(&goal.title, &goal.brief) {
            return;
        }
        match self.replace_name(goal, name.clone()).await {
            Ok(true) => goal.title = name,
            // A person was quicker.
            Ok(false) => {}
            Err(error) => tracing::warn!(?error, task = %goal.task, "a goal keeps its first name"),
        }
    }

    /// Compared and written at once: a person may rename the task at the same moment.
    async fn replace_name(&self, goal: &Goal, name: String) -> Result<bool> {
        let (task, known) = (goal.task, goal.title.clone());
        let changed = self.store.write(move |db| {
            Ok(db.execute(
                "UPDATE task SET name=?2, updated_at=?3
                 WHERE id=?1 AND name=?4 AND finished_at IS NULL",
                params![task.get(), name, Millis::now().0, known],
            )? == 1)
        });
        let changed = changed.await?;
        if changed {
            self.bus.publish(Topic::Task(task));
        }
        Ok(changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: &str = "Add dark mode to the landing page, and remember what people chose there last time they came";

    #[test]
    fn a_name_ends_with_a_word() {
        assert_eq!(cut("Short", 40), "Short");
        assert_eq!(cut(LONG, 40), "Add dark mode to the landing page, and…");
        assert_eq!(cut(LONG, 35), "Add dark mode to the landing page…");
        assert_eq!(cut(&"x".repeat(50), 40), format!("{}…", "x".repeat(39)));
        assert!(cut(&"wörter ".repeat(20), 40).chars().count() <= 40);
    }

    #[test]
    fn only_what_the_message_gave_is_automatic() {
        let client: String = LONG.chars().take(CUT).collect();
        let engine = cut(LONG, 80);
        let brief = format!("## {LONG}\n\nMore");
        for name in [&*client, &*engine, LONG, "New goal"] {
            assert!(is_automatic(name, &brief), "{name}");
        }
        for name in ["Dark mode", "Add dark mode", "Landing page", "Something…"] {
            assert!(!is_automatic(name, &brief), "{name}");
        }
        assert!(!is_automatic("Feature", ""));
        let tidy = tidied(&client, &brief).unwrap();
        assert!(tidy.ends_with('…') && LONG.starts_with(tidy.trim_end_matches('…')), "{tidy}");
        assert!(LONG[tidy.trim_end_matches('…').len()..].starts_with(' '), "{tidy}");
        for name in [&*engine, LONG, "Dark mode"] {
            assert_eq!(tidied(name, &brief), None, "{name}");
        }
    }

    #[test]
    fn a_commit_names_what_it_does() {
        for (message, said) in [
            ("feat(page): show the year\n\nBecause", "Show the year"),
            ("fix!: round prices", "Round prices"),
            ("Show the year", "Show the year"),
            ("Note: the year", "Note: the year"),
            ("été: oui", "Été: oui"),
            ("", ""),
        ] {
            assert_eq!(subject(message), said);
        }
    }
}
