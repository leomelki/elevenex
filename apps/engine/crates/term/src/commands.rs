//! The commands a shell ran, as its integration reports them.

use crate::{shell::Integration, signals::Mark};
use base::Millis;
use serde::Serialize;
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

/// Finished commands to remember, and how much text of them.
const KEEP: usize = 200;
const KEEP_BYTES: usize = 128 * 1024;
const PAGE: usize = 20;
/// A shell that has not reported by then has not taken our start-up file.
const SILENCE: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    /// Counts up from 1 within one terminal process.
    pub id: u64,
    pub command: Option<String>,
    /// The text is from the shell's history rather than from the shell itself.
    pub from_history: bool,
    pub cwd: Option<String>,
    /// `None` when the shell could only report the end.
    pub started_at: Option<Millis>,
    pub finished_at: Option<Millis>,
    pub duration_ms: Option<u64>,
    /// Offsets in the terminal's output.
    pub output_start: Option<u64>,
    pub output_end: Option<u64>,
    /// Missing while it runs, and when it ended without the shell saying how.
    pub exit_code: Option<i32>,
}

/// Finished commands never change, so a reader only asks for later ones.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandPage {
    pub commands: Vec<Command>,
    pub current: Option<Command>,
    /// Pass as `after` for what follows.
    pub next: u64,
    pub more: bool,
    /// Some between `after` and the first one here were forgotten.
    pub gap: bool,
}

pub struct Commands {
    pub directory: Option<String>,
    integration: Integration,
    asked: Instant,
    done: VecDeque<Command>,
    bytes: usize,
    current: Option<(Command, Instant)>,
    /// Reported before the command starts.
    announced: Option<(Option<String>, bool)>,
    next: u64,
    /// Offset of the prompt's end, while the shell reads a command there.
    prompt: Option<Prompt>,
    /// Something was typed that the shell may not have read yet.
    ahead: bool,
    /// The shell reports starts, so what has none was an empty line.
    reports_starts: bool,
}

#[derive(Clone, Copy)]
struct Prompt {
    at: u64,
    /// Nothing was typed ahead of it, and nothing since.
    clean: bool,
    /// Only plain characters and editing keys were typed at it.
    plain: bool,
}

impl Commands {
    pub fn new(integration: Integration) -> Self {
        Self {
            directory: None,
            integration,
            asked: Instant::now(),
            done: VecDeque::new(),
            bytes: 0,
            current: None,
            announced: None,
            next: 1,
            prompt: None,
            ahead: false,
            reports_starts: false,
        }
    }

    pub fn integration(&self) -> Integration {
        match self.integration {
            Integration::Pending if self.asked.elapsed() > SILENCE => Integration::Unsupported,
            state => state,
        }
    }
    pub fn is_tracking(&self) -> bool {
        self.integration == Integration::Active
    }
    pub fn current(&self) -> Option<&Command> {
        self.current.as_ref().map(|(command, _)| command)
    }
    pub fn last(&self) -> Option<&Command> {
        self.done.back()
    }
    /// Where the prompt ends, while the shell waits at it.
    pub fn prompt(&self) -> Option<u64> {
        self.prompt.map(|prompt| prompt.at)
    }
    /// Whether nothing was typed that the shell may still run from there.
    pub fn is_untouched(&self) -> bool {
        self.prompt.is_some_and(|prompt| prompt.clean)
    }
    /// Where the prompt ends, if a view may draw what is typed there before the
    /// shell echoes it.
    pub fn predictable(&self) -> Option<u64> {
        self.prompt.filter(|prompt| prompt.plain).map(|prompt| prompt.at)
    }

    pub fn mark(&mut self, mark: Mark, at: u64) {
        if self.integration == Integration::Disabled {
            return;
        }
        self.integration = Integration::Active;
        let mark = match mark {
            Mark::Command { text, exact } => {
                Mark::Command { text: text.map(without_trailing), exact }
            }
            other => other,
        };
        match mark {
            Mark::Directory(directory) => self.directory = directory,
            Mark::Command { text, exact } => match &mut self.current {
                Some((current, _)) if text.is_some() => {
                    (current.command, current.from_history) = (text, !exact);
                }
                Some(_) => {}
                None => self.announced = Some((text, exact)),
            },
            Mark::Started => {
                self.reports_starts = true;
                self.finish(None, at);
                self.begin(Some(at));
                self.prompt = None;
            }
            Mark::Completed(code) => {
                // The first prompt of a shell and an empty line complete nothing.
                let known = self.announced.as_ref().is_some_and(|(text, _)| text.is_some());
                if self.current.is_none() && known {
                    self.begin(None);
                } else if self.current.is_none() && !self.reports_starts {
                    // Perhaps a command it does not remember. The one before is
                    // then no longer what the person means by "again".
                    self.ahead = true;
                }
                self.finish(Some(code), at);
                self.announced = None;
                self.prompt = None;
            }
            Mark::Ready => {
                let clean = !std::mem::take(&mut self.ahead);
                self.prompt = Some(Prompt { at, clean, plain: true });
            }
            Mark::Disabled => {
                self.end(at);
                self.integration = Integration::Disabled;
            }
        }
    }

    /// Something was typed. What it was is not kept.
    pub fn typed(&mut self, input: &[u8]) {
        let Some(prompt) = &mut self.prompt else {
            self.ahead |= !input.is_empty();
            return;
        };
        prompt.clean = false;
        prompt.plain &= is_plain(input);
        if let Some(enter) = memchr::memchr2(b'\r', b'\n', input) {
            self.prompt = None;
            self.ahead = enter + 1 < input.len();
        }
    }

    /// The last command, if it failed and typing it again now does just that.
    pub fn repeatable(&self) -> Option<&str> {
        let last = self.last().filter(|last| last.exit_code.is_some_and(|code| code != 0))?;
        let text = last.command.as_deref()?;
        (self.is_untouched() && !text.contains(char::is_control)).then_some(text)
    }

    /// The shell is gone.
    pub fn end(&mut self, at: u64) {
        self.finish(None, at);
        self.prompt = None;
    }

    fn begin(&mut self, at: Option<u64>) {
        let (command, exact) = self.announced.take().unwrap_or_default();
        let command = Command {
            id: self.next,
            from_history: command.is_some() && !exact,
            command,
            cwd: self.directory.clone(),
            started_at: at.map(|_| Millis::now()),
            finished_at: None,
            duration_ms: None,
            output_start: at,
            output_end: None,
            exit_code: None,
        };
        self.next += 1;
        self.current = Some((command, Instant::now()));
    }
    fn finish(&mut self, code: Option<i32>, at: u64) {
        let Some((mut command, started)) = self.current.take() else { return };
        command.finished_at = Some(Millis::now());
        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        command.duration_ms = command.started_at.map(|_| elapsed);
        command.output_end = Some(at);
        command.exit_code = code;
        self.bytes += weight(&command);
        self.done.push_back(command);
        while self.done.len() > KEEP || self.bytes > KEEP_BYTES {
            let Some(first) = self.done.pop_front() else { break };
            self.bytes -= weight(&first);
        }
    }

    pub fn page(&self, after: u64) -> CommandPage {
        let last = self.done.back().map_or(0, |command| command.id);
        let before_first = self.done.front().map_or(last, |command| command.id - 1);
        // Ids from the future are from another process.
        let gap = after < before_first || after > last;
        let from = if gap { before_first } else { after };
        let commands: Vec<_> =
            self.done.iter().filter(|command| command.id > from).take(PAGE).cloned().collect();
        let next = commands.last().map_or(from, |command| command.id);
        CommandPage { commands, current: self.current().cloned(), next, more: next < last, gap }
    }

    /// Commands whose output starts within `(from, to]`.
    pub fn starts(&self, from: u64, to: u64) -> Vec<(u64, u64)> {
        let within = |command: &Command| {
            command
                .output_start
                .filter(|at| (from + 1..=to).contains(at))
                .map(|at| (command.id, at))
        };
        self.done.iter().chain(self.current()).filter_map(within).collect()
    }
}

/// Drop blanks at the end, which mean nothing unless they are escaped.
fn without_trailing(mut text: String) -> String {
    let end = text.trim_end().len();
    if !text[..end].ends_with(['\\', '`', '^']) {
        text.truncate(end);
    }
    text
}

fn weight(command: &Command) -> usize {
    let length = |text: &Option<String>| text.as_ref().map_or(0, String::len);
    size_of::<Command>() + length(&command.command) + length(&command.cwd)
}

/// Printable ASCII and the keys that edit a line in every shell.
fn is_plain(mut input: &[u8]) -> bool {
    const KEYS: [&[u8]; 12] = [
        b"\x1b[C", b"\x1b[D", b"\x1b[H", b"\x1b[F", b"\x1bOC", b"\x1bOD", b"\x1bOH", b"\x1bOF",
        b"\x1b[1~", b"\x1b[3~", b"\x1b[4~", b"\x1b[8~",
    ];
    while let Some(first) = input.first() {
        let used = match first {
            0x20..=0x7f | 0x08 | 0x01 | 0x05 | 0x15 | 0x17 => 1,
            _ => match KEYS.iter().find(|key| input.starts_with(key)) {
                Some(key) => key.len(),
                None => return false,
            },
        };
        input = &input[used..];
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shell() -> Commands {
        let mut commands = Commands::new(Integration::Pending);
        commands.mark(Mark::Completed(0), 1);
        commands.mark(Mark::Directory(Some("/work".into())), 1);
        commands.mark(Mark::Ready, 2);
        assert_eq!((commands.done.len(), commands.prompt()), (0, Some(2)), "nothing ran yet");
        commands
    }
    fn run(commands: &mut Commands, text: &str, code: i32, at: u64) {
        commands.typed(text.as_bytes());
        commands.typed(b"\r");
        commands.mark(Mark::Command { text: Some(text.into()), exact: true }, at);
        commands.mark(Mark::Started, at);
        commands.mark(Mark::Completed(code), at + 5);
        commands.mark(Mark::Ready, at + 7);
    }

    #[test]
    fn records_a_command_from_start_to_end() {
        let mut commands = shell();
        commands.typed(b"make\r");
        commands.mark(Mark::Command { text: Some("make".into()), exact: true }, 10);
        commands.mark(Mark::Started, 10);
        assert_eq!(commands.current().unwrap().command.as_deref(), Some("make"));
        assert_eq!(commands.prompt(), None);
        commands.mark(Mark::Completed(2), 90);
        let done = commands.last().unwrap();
        assert_eq!(
            (done.output_start, done.output_end, done.exit_code),
            (Some(10), Some(90), Some(2))
        );
        assert_eq!(done.cwd.as_deref(), Some("/work"));
        assert!(done.duration_ms.is_some());
        assert_eq!(commands.starts(9, 10), [(1, 10)]);
        assert_eq!(commands.starts(10, 90), []);
    }

    #[test]
    fn a_shell_that_only_reports_the_end_gets_no_invented_times() {
        let mut commands = shell();
        commands.mark(Mark::Command { text: Some("ls".into()), exact: false }, 9);
        commands.mark(Mark::Completed(0), 9);
        let done = commands.last().unwrap();
        assert!(done.from_history && done.started_at.is_none() && done.duration_ms.is_none());
        // An empty line reports no command.
        commands.mark(Mark::Command { text: None, exact: false }, 12);
        commands.mark(Mark::Completed(0), 12);
        assert_eq!(commands.done.len(), 1);
    }

    #[test]
    fn repeats_only_what_is_known_and_only_at_an_untouched_prompt() {
        let mut commands = shell();
        run(&mut commands, "false", 1, 10);
        assert_eq!(commands.repeatable(), Some("false"));
        commands.typed(b"x");
        assert_eq!(commands.repeatable(), None, "it would be added to what is there");
        let empty_line = |commands: &mut Commands| {
            commands.typed(b"\r");
            commands.mark(Mark::Command { text: None, exact: false }, 30);
            commands.mark(Mark::Completed(1), 30);
            commands.mark(Mark::Ready, 31);
        };
        empty_line(&mut commands);
        assert_eq!(commands.repeatable(), Some("false"));
        commands.reports_starts = false;
        empty_line(&mut commands);
        assert_eq!(commands.repeatable(), None, "it may have been a command");
        run(&mut commands, "two\nlines", 1, 40);
        assert_eq!(commands.repeatable(), None);
        run(&mut commands, "true", 0, 60);
        assert_eq!(commands.repeatable(), None);
        // Typed while it ran: that may still be waiting for the shell.
        commands.typed(b"sleep\r");
        commands.mark(Mark::Command { text: Some("sleep".into()), exact: true }, 80);
        commands.mark(Mark::Started, 80);
        commands.typed(b"ls");
        commands.mark(Mark::Completed(1), 90);
        commands.mark(Mark::Ready, 91);
        assert_eq!(commands.repeatable(), None);
    }

    #[test]
    fn allows_prediction_only_for_plain_editing_at_a_prompt() {
        let mut commands = shell();
        commands.typed(b"ls -la\x7f\x1b[D\x1b[3~");
        assert_eq!(commands.predictable(), Some(2));
        for keys in [b"\t".as_slice(), b"\x1b[A", b"\x1b[200~x", "é".as_bytes()] {
            let mut commands = shell();
            commands.typed(keys);
            assert_eq!((commands.predictable(), commands.prompt()), (None, Some(2)), "{keys:?}");
        }
        commands.typed(b"\r");
        assert_eq!(commands.predictable(), None);
    }

    #[test]
    fn pages_through_finished_commands() {
        let mut commands = shell();
        for n in 0..250 {
            run(&mut commands, &format!("run {n}"), 0, 100 * n + 10);
        }
        let first = commands.page(0);
        assert!(first.gap && first.more && first.commands.len() == PAGE);
        assert_eq!(first.commands[0].id, 51);
        let second = commands.page(first.next);
        assert!(!second.gap && second.commands[0].id == first.next + 1);
        let end = commands.page(250);
        assert_eq!((end.commands.len(), end.next, end.more, end.gap), (0, 250, false, false));
        assert!(commands.page(251).gap);
        assert_eq!(shell().page(0).next, 0);
    }

    #[test]
    fn stops_believing_a_shell_that_turned_it_off() {
        let mut commands = shell();
        commands.mark(Mark::Started, 5);
        commands.mark(Mark::Disabled, 6);
        commands.mark(Mark::Ready, 7);
        assert_eq!((commands.integration(), commands.prompt()), (Integration::Disabled, None));
        assert_eq!(commands.last().unwrap().exit_code, None);
    }
}
