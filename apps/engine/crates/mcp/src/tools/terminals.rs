//! Commands in terminals that the person sees too.

use super::{Me, REQUEST, Seconds, seconds, shape::yes};
use crate::{
    args::{Within, args, words, wrong},
    tool::{Effect, Tool},
};
use base::{Error, Millis, Result};
use serde_json::{Value, json};
use std::time::Duration;
use term::{Actor, Look, Page, Program, ReadRequest, RunRequest, RunRow, RunState, Until};

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "run_terminal",
            Effect::Acts,
            "Open a user-visible terminal only when the user needs to type or take over, for example to answer setup prompts. Use your own shell tool for routine commands, including Git checks, servers and watchers. This runs in your task's checkout, outside any sandbox, and may need user approval. Pass command, argv or shell. Give the user `link` to take over.",
            run,
        ),
        Tool::new(
            "read_terminal",
            Effect::Reads,
            "Read what a terminal printed. Pass `cursor` for only what is new.",
            read,
        ),
        Tool::new(
            "write_terminal",
            Effect::Acts,
            "Continue an interaction in a shared terminal and read its response. Use your own shell tool for routine commands.",
            write,
        ),
        Tool::new(
            "stop_terminal",
            Effect::Acts,
            "Stop a program you started. Its output stays unless you also `close` it. To interrupt a command in a shell, send ctrl-c with write_terminal.",
            stop,
        ),
        Tool::new(
            "list_terminals",
            Effect::Reads,
            "Terminals you started or the user shared with you. With requestId, the one that request started.",
            list,
        ),
    ]
}

impl Me {
    async fn actor(&self) -> Result<Actor> {
        Ok(Actor { task: self.row().await?.task, session: self.id })
    }
}

words!(For { End = "end", Output = "output", Quiet = "quiet" });

impl For {
    fn until(self) -> Until {
        /// Programs that print in bursts rarely pause for longer.
        const PAUSE: Duration = Duration::from_millis(800);
        match self {
            Self::End => Until::End,
            Self::Output => Until::Output,
            Self::Quiet => Until::Quiet(PAUSE),
        }
    }
}

type Chars = Within<200, 48_000>;
fn chars(asked: Option<Chars>) -> usize {
    asked.map_or(8_000, |most| most.0 as usize)
}

args! { Run {
    request_id: String = REQUEST,
    command: Option<String> = "One line for PowerShell on Windows, /bin/sh elsewhere.",
    argv: Option<Vec<String>> = "A program and its arguments, passed on literally.",
    shell: bool = "Start an interactive shell for the user to take over.",
    cwd: Option<String> = "Relative to the checkout.",
    title: Option<String> = "",
    wait_for: Option<For> = "end if omitted, quiet for a shell. The program goes on if the time runs out.",
    wait_seconds: Option<Seconds> = "10 if omitted.",
    max_chars: Option<Chars> = "8000 if omitted.",
} }

async fn run(me: Me, args: Run) -> Result<Value> {
    let program = match (args.command, args.argv, args.shell) {
        (Some(line), None, false) => Program::Line(line),
        (None, Some(words), false) => Program::Vector(words),
        (None, None, true) => Program::Shell,
        _ => return Err(wrong("Pass exactly one of command, argv and shell.".into())),
    };
    let until = args.wait_for.unwrap_or(match program {
        Program::Shell => For::Quiet,
        _ => For::End,
    });
    let authority = me.authority().await?;
    let actor = me.actor().await?;
    let checkout = me.engine.work.checkout(actor.task).await?;
    let request = RunRequest {
        request_id: request(&args.request_id),
        program,
        title: args.title,
        cwd: args.cwd,
        // Somebody has to have allowed it: the mode, the harness, or now the
        // person in the terminal itself.
        ask: !authority.unrestricted && !authority.asked,
    };
    let terminals = &me.engine.terminals;
    let handle = terminals.run(actor, &checkout.path, request).await?;
    let look = ReadRequest {
        look: Look::Since(None),
        until: until.until(),
        within: seconds(args.wait_seconds, 10),
        limit: chars(args.max_chars),
    };
    shown(terminals.read(actor, &handle, look).await?)
}

/// `term` takes plain words only, and agents may send any id.
fn request(id: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "._-:".contains(c);
    if (1..=100).contains(&id.len()) && id.chars().all(plain) {
        return id.to_owned();
    }
    format!("sha:{}", &base::digest_hex([id.as_bytes()])[..40])
}

words!(See { Tail = "tail", Screen = "screen" });

args! { Read {
    terminal: String = "",
    cursor: Option<String> = "From an earlier reply for this terminal.",
    view: Option<See> = "tail: the last lines. screen: what an interactive program shows now. Everything from the start if both this and cursor are omitted.",
    wait_for: Option<For> = "end, output (anything new), or quiet (new output, then a pause). Does not wait if omitted.",
    wait_seconds: Option<Seconds> = "30 if omitted.",
    max_chars: Option<Chars> = "8000 if omitted.",
} }

async fn read(me: Me, args: Read) -> Result<Value> {
    let look = match (&args.cursor, args.view) {
        (Some(_), Some(_)) => return Err(wrong("Pass either cursor or view.".into())),
        (Some(cursor), None) => Look::Since(Some(cursor.parse()?)),
        (None, Some(See::Tail)) => Look::Tail,
        (None, Some(See::Screen)) => Look::Screen,
        (None, None) => Look::Since(None),
    };
    let request = ReadRequest {
        look,
        until: args.wait_for.map_or(Until::Now, For::until),
        within: seconds(args.wait_seconds, 30),
        limit: chars(args.max_chars),
    };
    shown(me.engine.terminals.read(me.actor().await?, &args.terminal, request).await?)
}

words!(Key {
    Enter = "enter",
    Tab = "tab",
    Escape = "escape",
    Backspace = "backspace",
    Up = "up",
    Down = "down",
    Left = "left",
    Right = "right",
    CtrlC = "ctrl-c",
    CtrlD = "ctrl-d",
});

impl Key {
    fn bytes(self) -> &'static str {
        match self {
            Self::Enter => "\r",
            Self::Tab => "\t",
            Self::Escape => "\x1b",
            Self::Backspace => "\x7f",
            Self::Up => "\x1b[A",
            Self::Down => "\x1b[B",
            Self::Right => "\x1b[C",
            Self::Left => "\x1b[D",
            Self::CtrlC => "\x03",
            Self::CtrlD => "\x04",
        }
    }
}

args! { Write {
    request_id: String = REQUEST,
    terminal: String = "",
    text: Option<String> = "Typed as it is.",
    keys: Option<Vec<Key>> = "Pressed after the text.",
    submit: bool = "Press enter at the end.",
    wait_for: Option<For> = "quiet if omitted.",
    wait_seconds: Option<Seconds> = "10 if omitted.",
    max_chars: Option<Chars> = "8000 if omitted.",
} }

async fn write(me: Me, args: Write) -> Result<Value> {
    let mut input = args.text.unwrap_or_default();
    input.extend(args.keys.unwrap_or_default().into_iter().map(Key::bytes));
    if args.submit {
        input.push('\r');
    }
    if input.is_empty() {
        return Err(wrong("Pass text or keys.".into()));
    }
    let actor = me.actor().await?;
    let terminals = &me.engine.terminals;
    let from =
        terminals.write(actor, &args.terminal, &request(&args.request_id), input.as_bytes())?;
    let look = ReadRequest {
        look: Look::Since(Some(from)),
        until: args.wait_for.unwrap_or(For::Quiet).until(),
        within: seconds(args.wait_seconds, 10),
        limit: chars(args.max_chars),
    };
    shown(terminals.read(actor, &args.terminal, look).await?)
}

args! { Stop {
    terminal: String = "",
    close: bool = "Also close its tab.",
} }

async fn stop(me: Me, args: Stop) -> Result<Value> {
    let actor = me.actor().await?;
    let terminals = me.engine.terminals.clone();
    let row = me
        .carry_out(async move {
            let row = terminals.stop_run(actor, &args.terminal).await?;
            // One that is gone already has no tab either.
            if args.close && row.terminal_id.is_some() {
                terminals.release(actor, &args.terminal).await?;
            }
            Ok(row)
        })
        .await?;
    Ok(described(&row))
}

args! { List {
    request_id: Option<String> = "",
    cursor: Option<String> = "",
} }

async fn list(me: Me, args: List) -> Result<Value> {
    const PAGE: u32 = 20;
    let actor = me.actor().await?;
    let terminals = &me.engine.terminals;
    if let Some(id) = args.request_id {
        let run = terminals.run_by_request(actor, &request(&id)).await?;
        return Ok(json!({ "terminals": run.iter().map(described).collect::<Vec<_>>() }));
    }
    let before = args.cursor.as_deref().map(|cursor| {
        let (at, handle) = cursor.split_once('.')?;
        Some((Millis(at.parse().ok()?), handle.to_owned()))
    });
    let before = match before {
        Some(None) => return Err(wrong("`cursor` must be one that this tool returned.".into())),
        Some(before) => before,
        None => None,
    };
    let rows = terminals.runs(actor, before, PAGE).await?;
    let runs = rows.iter().filter(|row| !row.shared).count();
    let last = rows.last().filter(|_| runs == PAGE as usize);
    let cursor = last.and_then(|row| Some(format!("{}.{}", row.created_at?.0, row.handle)));
    Ok(json!({ "terminals": rows.iter().map(described).collect::<Vec<_>>(), "cursor": cursor }))
}

fn described(row: &RunRow) -> Value {
    json!({
        "terminal": row.handle,
        "title": row.title,
        "command": row.command.as_ref().filter(|command| **command != row.title),
        "state": state(row),
        "exitCode": row.exit_code,
        "detail": row.detail,
        "userHasKeyboard": yes(row.held),
        "sharedByUser": yes(row.shared),
        "services": Some(&row.services).filter(|services| !services.is_empty()),
        "started": row.created_at.map(super::shape::when),
    })
}

/// The desktop knows a command that waits for the person by this word.
fn state(row: &RunRow) -> Value {
    match row.state {
        RunState::Asking => "pending_approval".into(),
        state => json!(state),
    }
}

fn shown(page: Page) -> Result<Value> {
    if page.run.state == RunState::Declined {
        return Err(Error::forbidden("The user did not allow this command.").code("declined"));
    }
    let mut shown = described(&page.run);
    // Known to the caller, who has just passed or received it.
    shown["command"] = Value::Null;
    shown["started"] = Value::Null;
    shown["output"] = page.text.into();
    if let Some(screen) = page.screen {
        shown["output"] = screen.text.into();
        shown["cursorAt"] = json!({ "row": screen.cursor_row, "column": screen.cursor_col });
        shown["fullScreen"] = json!(yes(screen.alternate));
    }
    shown["cursor"] = json!(page.next);
    shown["more"] = json!(yes(page.more));
    shown["gap"] = json!(page.gap.then_some("Earlier output was not kept."));
    shown["tail"] = json!(page.tail);
    shown["waitingForInput"] = json!(yes(page.waiting_for_input));
    shown["lastCommand"] = json!(page.last_command);
    if page.archived {
        // The desktop knows this word, and there is nothing left to open.
        shown["outputExpired"] = true.into();
    } else {
        shown["link"] = format!("[Open terminal](elevenex-terminal:{})", page.run.handle).into();
    }
    shown["next"] = json!(match page.run.state {
        RunState::Asking =>
            Some("The user has to allow this in the terminal. Read it to wait for that."),
        _ if page.run.held => Some(
            "The user has taken the keyboard. Its output is not shown to you until they give it back."
        ),
        _ => None,
    });
    Ok(shown)
}
