//! What a user-role message really is.
//!
//! Claude Code puts much more than the person's words into user messages:
//! command output, news about background work, messages from its own agents and
//! instructions for the model. Each has a wrapper that is part of its format.

use crate::record::Origin;
use harness::{Notice, NoticeKind, Tone};
use std::borrow::Cow;

#[derive(Debug, PartialEq)]
pub enum Said<'a> {
    Person(Cow<'a, str>),
    Notice(Notice),
    /// Background work ended.
    Finished(Finished<'a>),
    /// One of the conversation's own agents, or another session, wrote this.
    Peer(Peer<'a>),
    /// Meant for the model only.
    Nothing,
}

#[derive(Debug, PartialEq)]
pub struct Finished<'a> {
    pub task: &'a str,
    pub call: Option<&'a str>,
    pub status: &'a str,
    pub summary: &'a str,
    pub report: Option<&'a str>,
}

#[derive(Debug, PartialEq)]
pub struct Peer<'a> {
    pub name: Option<Cow<'a, str>>,
    /// Certain, because Claude Code stamped it. `from` is only a claim.
    pub agent: Option<&'a str>,
    pub from: Option<Cow<'a, str>>,
    pub body: String,
    /// The text is the agent's final report.
    pub report: bool,
}

pub fn notice(kind: NoticeKind, tone: Tone, title: impl Into<String>, detail: &str) -> Notice {
    Notice { kind, tone, title: title.into(), detail: detail.trim().to_owned(), inbound: None }
}

pub fn read<'a>(text: &'a str, origin: Option<&'a Origin<'a>>, meta: bool) -> Said<'a> {
    let kind = origin.and_then(|origin| origin.kind);
    if kind == Some("human") && !meta {
        return Said::Person(text.into());
    }
    let value = text.trim();
    if matches!(
        value,
        "[Request interrupted by user]" | "[Request interrupted by user for tool use]"
    ) {
        return Said::Notice(notice(NoticeKind::Interruption, Tone::Info, "Stopped", ""));
    }
    if let Some(peer) = peer(value, origin) {
        return Said::Peer(peer);
    }
    if value.starts_with("<task-notification>") {
        return task(value);
    }
    if let Some(said) = command(value) {
        return said;
    }
    match kind {
        Some("task-notification") => {
            let title = "News from background work";
            return Said::Notice(notice(NoticeKind::Background, Tone::Info, title, value));
        }
        Some("channel") => {
            let server = origin.and_then(|origin| origin.server.as_deref()).unwrap_or("a channel");
            let title = format!("Message from {server}");
            return Said::Notice(notice(NoticeKind::Notification, Tone::Info, title, value));
        }
        Some("auto-continuation" | "coordinator" | "observer" | "observer-activity") => {
            return Said::Nothing;
        }
        _ => {}
    }
    if meta {
        return match skill(value) {
            Some(name) => {
                let title = format!("Loaded skill {name}");
                Said::Notice(notice(NoticeKind::Skill, Tone::Info, title, ""))
            }
            None => Said::Nothing,
        };
    }
    if value == "No response requested." || enclosed(value, "system-reminder").is_some() {
        return Said::Nothing;
    }
    Said::Person(text.into())
}

/// Slash and `!` commands typed in a terminal, and what they printed.
fn command(value: &str) -> Option<Said<'_>> {
    if value.starts_with("<command-name>") || value.starts_with("<command-message>") {
        let name = tag(value, "command-name")?;
        // Choosing a model is recorded as if it had been typed.
        if name == "/model" {
            return Some(Said::Nothing);
        }
        let args = tag(value, "command-args").unwrap_or_default();
        let space = if args.is_empty() { "" } else { " " };
        return Some(Said::Person(format!("{name}{space}{args}").into()));
    }
    if let Some(input) = enclosed(value, "bash-input") {
        return Some(Said::Person(format!("! {input}").into()));
    }
    if value.starts_with("<local-command-caveat>") {
        return Some(Said::Nothing);
    }
    let (output, tone) = if let Some(output) = enclosed(value, "local-command-stdout") {
        (Cow::Borrowed(output), Tone::Info)
    } else if let Some(output) = enclosed(value, "local-command-stderr") {
        (Cow::Borrowed(output), Tone::Warning)
    } else if value.starts_with("<bash-stdout>") {
        let parts = [tag(value, "bash-stdout"), tag(value, "bash-stderr")];
        let parts: Vec<_> = parts.into_iter().flatten().filter(|part| !part.is_empty()).collect();
        (Cow::Owned(parts.join("\n")), Tone::Info)
    } else {
        return None;
    };
    Some(command_output(&output, None, tone).map_or(Said::Nothing, Said::Notice))
}

/// `None` when it only repeats what is shown in another way.
pub fn command_output(output: &str, command: Option<&str>, tone: Tone) -> Option<Notice> {
    let output = plain(output);
    let output = output.trim();
    if output.is_empty() || output.starts_with("Set model to") || output == "Compacted" {
        return None;
    }
    let title = match command {
        Some(command) => format!("Output of /{}", command.trim_start_matches('/')),
        None => "Command output".into(),
    };
    Some(notice(NoticeKind::Notification, tone, title, output))
}

fn task(value: &str) -> Said<'_> {
    let summary = tag(value, "summary").unwrap_or_default();
    if let (Some(task), Some(status)) = (tag(value, "task-id"), tag(value, "status"))
        && matches!(status, "completed" | "failed" | "killed" | "stopped")
    {
        let report = tag(value, "result").filter(|report| !report.is_empty());
        let call = tag(value, "tool-use-id");
        return Said::Finished(Finished { task, call, status, summary, report });
    }
    let title = if summary.is_empty() { "News from background work" } else { summary };
    let detail = tag(value, "event").unwrap_or_default();
    Said::Notice(notice(NoticeKind::Background, Tone::Info, title, detail))
}

fn peer<'a>(value: &'a str, origin: Option<&'a Origin<'a>>) -> Option<Peer<'a>> {
    let known = origin.filter(|origin| origin.kind == Some("peer"));
    let envelope = value
        .strip_prefix("Another Claude session sent a message:")
        .unwrap_or(value)
        .trim_start()
        .strip_prefix("<agent-message ")
        .and_then(|rest| rest.strip_suffix("</agent-message>"))
        .and_then(|rest| rest.split_once('>'));
    if known.is_none() && envelope.is_none() {
        return None;
    }
    let claimed = envelope.and_then(|(attributes, _)| attribute(attributes, "from"));
    let body = known
        .and_then(|origin| origin.body.as_deref())
        .or(envelope.map(|(_, body)| body))
        .unwrap_or(value)
        .trim();
    let report = hand_back(body);
    Some(Peer {
        name: known.and_then(|origin| origin.name.as_deref()).map(Cow::Borrowed),
        agent: known.and_then(|origin| origin.sender),
        from: claimed
            .or_else(|| known.and_then(|origin| origin.from.as_deref()))
            .map(Cow::Borrowed),
        report: report.is_some(),
        body: report.unwrap_or_else(|| body.to_owned()),
    })
}

/// The report inside the frame an agent's last message arrives in.
pub fn hand_back(text: &str) -> Option<String> {
    let rest = text.strip_prefix("[Subagent hand-back]")?;
    let framed = rest
        .split_once('\n')
        .filter(|(line, body)| {
            line.trim_end().ends_with("The report follows:") && body.starts_with("  ")
        })
        .map(|(_, body)| body);
    Some(match framed {
        // The frame indents the report, which would turn Markdown into code.
        Some(body) => {
            let lines = body.lines().map(|line| line.strip_prefix("  ").unwrap_or(line));
            lines.collect::<Vec<_>>().join("\n").trim_end().to_owned()
        }
        None => rest.trim().to_owned(),
    })
}

fn skill(value: &str) -> Option<&str> {
    if let Some(rest) = value.strip_prefix("<skill_content ") {
        return attribute(rest.split_once('>')?.0, "name");
    }
    let folder = value.strip_prefix("Base directory for this skill:")?.lines().next()?.trim();
    folder.rsplit(['/', '\\']).find(|part| !part.is_empty())
}

/// The trimmed text of the first `<name>` element.
fn tag<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let start = text.find(&format!("<{name}>"))? + name.len() + 2;
    let length = text[start..].find(&format!("</{name}>"))?;
    Some(text[start..start + length].trim())
}
/// The content if the element is the whole text.
pub fn enclosed<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    text.trim()
        .strip_prefix(&format!("<{name}>"))?
        .strip_suffix(&format!("</{name}>"))
        .map(str::trim)
}
fn attribute<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let rest = &text[text.find(&format!("{name}="))? + name.len() + 1..];
    let quote = rest.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    rest[1..].split_once(quote).map(|(value, _)| value.trim()).filter(|value| !value.is_empty())
}

/// Without terminal colours and other control characters.
pub fn plain(text: &str) -> Cow<'_, str> {
    let control = |c: char| c.is_control() && !matches!(c, '\n' | '\t');
    if !text.contains(control) {
        return text.into();
    }
    let mut kept = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            if !control(c) {
                kept.push(c);
            }
            continue;
        }
        if chars.next() == Some('[') {
            // Parameters end at the first letter or symbol from `@` on.
            chars.by_ref().find(|c| ('@'..='~').contains(c));
        }
    }
    kept.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn origin(json: &str) -> Origin<'_> {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn tells_a_persons_words_from_claude_codes_own() {
        let person = |text: &str, wanted: &str| {
            assert_eq!(read(text, None, false), Said::Person(wanted.to_owned().into()));
        };
        person("fix <b>this</b>\n", "fix <b>this</b>\n");
        person(
            "<command-message>compact</command-message>\n<command-name>/compact</command-name>\n\
             <command-args>keep the API</command-args>",
            "/compact keep the API",
        );
        person("<bash-input>ls</bash-input>", "! ls");

        for hidden in [
            "<command-name>/model</command-name><command-args>opus</command-args>",
            "<local-command-stdout>Set model to `opus`</local-command-stdout>",
            "<local-command-stdout></local-command-stdout>",
            "<local-command-caveat>x</local-command-caveat>",
            "<system-reminder>be brief</system-reminder>",
            "No response requested.",
        ] {
            assert_eq!(read(hidden, None, false), Said::Nothing, "{hidden}");
        }
        assert_eq!(read("[Image: source: /tmp/a.png]", None, true), Said::Nothing);

        // The person may quote any of these.
        let human = origin(r#"{"kind":"human"}"#);
        let quoted = "<system-reminder>what is this?</system-reminder>";
        assert_eq!(read(quoted, Some(&human), false), Said::Person(quoted.into()));
    }

    #[test]
    fn shows_command_output_without_colours() {
        let Said::Notice(notice) = read(
            "<local-command-stderr>\u{1b}[1;31mno\u{1b}[0m</local-command-stderr>",
            None,
            false,
        ) else {
            panic!("not a notice")
        };
        assert_eq!((notice.detail.as_str(), notice.tone), ("no", Tone::Warning));
    }

    #[test]
    fn reads_the_end_of_background_work() {
        let text = "<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>t1</tool-use-id>\n\
                    <status>completed</status>\n<summary>Agent \"x\" finished</summary>\n\
                    <result>All **good**.</result>\n</task-notification>";
        let wanted = Finished {
            task: "a1",
            call: Some("t1"),
            status: "completed",
            summary: "Agent \"x\" finished",
            report: Some("All **good**."),
        };
        assert_eq!(read(text, None, false), Said::Finished(wanted));

        let event = "<task-notification><task-id>m</task-id><summary>Monitor event</summary>\
                     <event>line</event></task-notification>";
        let Said::Notice(notice) = read(event, None, false) else { panic!("not a notice") };
        assert_eq!((notice.title.as_str(), notice.detail.as_str()), ("Monitor event", "line"));
    }

    #[test]
    fn unwraps_messages_from_agents() {
        let text = "<agent-message from=\"scout\">\n[Subagent hand-back] scout is done. \
                    The report follows:\n  # Found\n    code\n</agent-message>";
        let Said::Peer(peer) = read(text, None, false) else { panic!("not a peer") };
        assert_eq!((peer.from.as_deref(), peer.agent), (Some("scout"), None));
        assert_eq!((peer.report, peer.body.as_str()), (true, "# Found\n  code"));

        let known = origin(r#"{"kind":"peer","from":"x","name":"Scout","senderTaskId":"a1"}"#);
        let Said::Peer(peer) = read("hello", Some(&known), true) else { panic!("not a peer") };
        assert_eq!((peer.name.as_deref(), peer.agent), (Some("Scout"), Some("a1")));
        assert_eq!((peer.report, peer.body.as_str()), (false, "hello"));
    }

    #[test]
    fn names_the_skill_that_was_loaded() {
        for text in [
            "Base directory for this skill: C:\\skills\\pdf\n\n# PDF",
            "<skill_content name=\"pdf\">x</skill_content>",
        ] {
            let Said::Notice(notice) = read(text, None, true) else { panic!("not a notice") };
            assert_eq!(notice.title, "Loaded skill pdf");
        }
    }
}
