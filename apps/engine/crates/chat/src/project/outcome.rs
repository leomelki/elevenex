//! Whether a command failed, and which facts about it are known.

use super::input::Fields;
use crate::wire::Execution;
use harness::{Body, Item, ToolCall, ToolKind, ToolResult};

/// A result as a person would judge it.
pub struct Outcome {
    pub failed: bool,
    pub execution: Option<Execution>,
}

/// Commands and the reads some agents do by command. Other tools may carry an
/// `exitCode` as ordinary data.
#[derive(Default)]
struct Command {
    command: Option<String>,
    cwd: Option<String>,
}
impl Command {
    fn of(call: &ToolCall) -> Option<Self> {
        if !matches!(call.kind, ToolKind::Shell | ToolKind::Read) {
            return None;
        }
        let input = Fields::of(call.input.as_str());
        let command = input.text(&["command"]);
        let cwd = input.text(&["cwd", "workdir"]).filter(|cwd| base::utf16_len(cwd) <= 4000);
        (call.kind == ToolKind::Shell || command.is_some()).then_some(Self { command, cwd })
    }
}

pub fn of_call(call: &ToolCall) -> Option<Execution> {
    let cwd = Command::of(call)?.cwd?;
    Some(Execution { cwd: Some(cwd), ..Execution::default() })
}

pub fn of_result(result: &ToolResult, call: Option<&ToolCall>) -> Outcome {
    let command = match call {
        Some(call) => Command::of(call),
        None => result.execution.is_some().then(Command::default),
    };
    let Some(command) = command else {
        return Outcome { failed: result.failed, execution: None };
    };
    let known = result.execution.clone().unwrap_or_default();
    let interrupted = known.interrupted == Some(true);
    let expected = known.exit_code == Some(1)
        && !interrupted
        && command.command.as_deref().is_some_and(|script| may_exit_one(script, &result.text));
    let execution = Execution {
        cwd: command.cwd.or(known.cwd),
        exit_code: known.exit_code,
        expected_exit: expected,
        interrupted: known.interrupted,
        output_is_text: known.output_is_text,
    };
    let failed = interrupted
        || !expected && (result.failed || known.exit_code.is_some_and(|code| code != 0));
    let empty = execution == Execution::default();
    Outcome { failed, execution: (!empty).then_some(execution) }
}

/// Whether this item, on its own, reports a failure.
pub fn item_failed(item: &Item, call: Option<&ToolCall>) -> bool {
    match &item.body {
        Body::Error { .. } => true,
        Body::Result(result) => of_result(result, call).failed,
        _ => false,
    }
}

/// Exit code 1 is how some commands say "no": nothing found, files differ.
fn may_exit_one(script: &str, output: &str) -> bool {
    if script.len() > 16_000 {
        return false;
    }
    let script = script.trim();
    is_probe(script) || is_optional_read(script, output)
}

/// Only a standalone probe counts. Quoted patterns may contain shell operators,
/// so plain literals are masked first. Anything ambiguous, redirected or
/// compound is not recognized: its status may come from another program.
fn is_probe(script: &str) -> bool {
    let simple = mask_literals(script);
    if simple.contains(|c| "'\"\r\n;|&<>$`{}()#\\".contains(c)) {
        return false;
    }
    let mut words = simple.split([' ', '\t']).filter(|word| !word.is_empty());
    let Some(program) = words.next() else { return false };
    let mut args: Vec<&str> = words.collect();
    if args.is_empty() {
        return false;
    }
    let name = program.strip_prefix("/usr/bin/").or_else(|| program.strip_prefix("/bin/"));
    let name = name.unwrap_or(program);
    match name.strip_suffix(".exe").unwrap_or(name) {
        "rg" | "grep" | "pgrep" | "cmp" | "diff" => true,
        "command" => args.len() == 2 && args[0] == "-v",
        name @ ("[" | "[[" | "test") => {
            let closed = match name {
                "[" => args.pop() == Some("]"),
                "[[" => args.pop() == Some("]]"),
                _ => true,
            };
            let mut flag = args.first().copied().unwrap_or_default().chars();
            closed
                && args.len() == 2
                && flag.next() == Some('-')
                && flag.next().is_some_and(|c| "bcdefghLprstuwxz".contains(c))
                && flag.next().is_none()
        }
        "git" => match args.split_first() {
            Some((&("grep" | "check-ignore"), options)) => !options.is_empty(),
            Some((&"merge-base", options)) => options.len() == 3 && options[0] == "--is-ancestor",
            Some((&"diff", options)) => options
                .iter()
                .take_while(|option| **option != "--")
                .any(|option| matches!(*option, "--quiet" | "--exit-code" | "--no-index")),
            _ => false,
        },
        _ => false,
    }
}

fn mask_literals(script: &str) -> String {
    let mut out = String::with_capacity(script.len());
    let mut rest = script;
    while let Some(at) = rest.find(['\'', '"']) {
        out.push_str(&rest[..at]);
        let quote = &rest[at..=at];
        let stops: &[char] =
            if quote == "'" { &['\'', '\n'] } else { &['"', '\\', '$', '`', '\n'] };
        let inside = &rest[at + 1..];
        match inside.find(stops) {
            Some(end) if inside[end..].starts_with(quote) => {
                out.push_str("ARG");
                rest = &inside[end + 1..];
            }
            _ => {
                out.push_str(quote);
                rest = inside;
            }
        }
    }
    out.push_str(rest);
    out
}

/// PowerShell returns 1 when the last of several reads names optional files that
/// do not exist, even though the others produced output.
fn is_optional_read(script: &str, output: &str) -> bool {
    let sample = base::clip(output, 4096).text.trim();
    if script.contains(|c| "\r\n|&<>$`{}()#".contains(c))
        || !script.contains(';')
        || sample.is_empty()
        || matches!(sample, "Exit code: 1" | "Command exited with code 1")
    {
        return false;
    }
    let statements: Vec<&str> = script.split(';').map(str::trim).collect();
    let reads = |statement: &&str| {
        let mut words = statement.split_whitespace();
        words.next().is_some_and(|word| word.eq_ignore_ascii_case("get-content"))
            && words.next().is_some()
    };
    let last = statements.last().copied().unwrap_or_default().to_ascii_lowercase();
    let mut end = last.split_whitespace().rev();
    last.contains(['*', '?'])
        && end.next() == Some("silentlycontinue")
        && end.next() == Some("-erroraction")
        && statements.iter().all(reads)
}

#[cfg(test)]
mod tests {
    use super::*;
    use harness::Json;
    use serde_json::json;

    fn shell(command: &str) -> ToolCall {
        ToolCall {
            call_id: "c".into(),
            kind: ToolKind::Shell,
            title: "Bash".into(),
            name: "Bash".into(),
            input: Json::from_value(&json!({ "command": command })),
            agent: None,
        }
    }
    fn exit(code: i64, text: &str) -> ToolResult {
        ToolResult {
            call_id: "c".into(),
            text: text.into(),
            failed: true,
            images: vec![],
            execution: Some(harness::Execution { exit_code: Some(code), ..Default::default() }),
            detail: None,
        }
    }

    #[test]
    fn a_negative_answer_is_not_a_failure() {
        for script in [
            "rg missing src",
            "grep -q pattern file",
            "git grep missing",
            "diff a b",
            "git diff --quiet",
            "/usr/bin/grep -E 'missing|absent' /dev/null",
            "rg \"(foo|bar)\" src",
            "git diff --cached --exit-code",
            "cmp -s a b",
            "command -v missing_tool",
            "pgrep -x missing",
            "test -f optional",
            "[ -d \"optional directory\" ]",
            "[[ -e optional ]]",
            "git merge-base --is-ancestor HEAD main",
        ] {
            let outcome = of_result(&exit(1, ""), Some(&shell(script)));
            assert!(!outcome.failed && outcome.execution.unwrap().expected_exit, "{script}");
            assert!(of_result(&exit(2, ""), Some(&shell(script))).failed, "{script}");
        }
    }

    #[test]
    fn nothing_else_is_excused() {
        for script in [
            "pnpm test",
            "rg pattern | npm test",
            "grep a b && false",
            "rg a; exit 1",
            "test -f missing || npm test",
            "command -v node && pnpm test",
            "cmp a b > missing/output",
            "git diff -- --quiet",
            "git diff --check",
            "grep \"unterminated",
            "test -f x\nfalse",
            "grep",
            "npm test; Get-Content *.log -ErrorAction SilentlyContinue",
            "Get-Content a; Get-Content *.log",
            "Get-Content a; Get-Content $(exit 1)/* -ErrorAction SilentlyContinue",
        ] {
            assert!(of_result(&exit(1, "partial"), Some(&shell(script))).failed, "{script}");
        }
    }

    #[test]
    fn an_optional_wildcard_read_is_expected_only_with_output() {
        let script = "Get-Content a.log; Get-Content build-*/log -ErrorAction SilentlyContinue";
        assert!(!of_result(&exit(1, "text\r\n"), Some(&shell(script))).failed);
        for nothing in ["", "Exit code: 1\r\n", "Command exited with code 1"] {
            assert!(of_result(&exit(1, nothing), Some(&shell(script))).failed, "{nothing:?}");
        }
    }

    #[test]
    fn interruptions_fail_and_unknown_facts_stay_unknown() {
        let mut result = exit(1, "");
        result.execution = Some(harness::Execution {
            exit_code: Some(1),
            interrupted: Some(true),
            ..Default::default()
        });
        assert!(of_result(&result, Some(&shell("rg x"))).failed);
        result.execution = None;
        result.failed = false;
        let outcome = of_result(&result, Some(&shell("ls")));
        assert!(!outcome.failed && outcome.execution.is_none());
        // An MCP tool may return anything, including something like an exit code.
        let other = ToolCall { kind: ToolKind::Mcp, ..shell("rg x") };
        let outcome = of_result(&exit(0, ""), Some(&other));
        assert!(outcome.failed && outcome.execution.is_none());
    }
}
