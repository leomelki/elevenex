//! How a command an agent ran is shown.

/// `bash -lc 'cargo test'` reads as `cargo test`. Only plain command-string
/// forms are unwrapped; anything else is shown as it is.
pub fn unwrap(command: &str) -> &str {
    let Some((program, rest)) = split_program(command) else { return command };
    let Some(used) = command_switch(program, rest) else { return command };
    let script = rest[used..].trim();
    if script.is_empty() { command } else { unquote(script) }
}

/// Some agents record the argument vector instead of a string.
pub fn from_argv(argv: &[&str]) -> String {
    let Some((program, args)) = argv.split_first() else { return String::new() };
    if program.trim().is_empty() {
        return String::new();
    }
    if let Some((script, switches)) = args.split_last()
        && !switches.is_empty()
        && switches.iter().all(|arg| !arg.is_empty() && !arg.contains(char::is_whitespace))
    {
        let flags = switches.join(" ");
        // The last argument is already the literal script. Keep its quotes.
        if command_switch(program, &flags) == Some(flags.len()) {
            return (*script).to_owned();
        }
    }
    let plain = |arg: &str| {
        !arg.is_empty() && arg.chars().all(|c| c.is_alphanumeric() || "_./:\\-".contains(c))
    };
    let quote = |arg: &&str| if plain(arg) { (*arg).to_owned() } else { format!("{arg:?}") };
    argv.iter().map(quote).collect::<Vec<_>>().join(" ")
}

/// Length of the switches up to and including the one that takes a script.
fn command_switch(program: &str, rest: &str) -> Option<usize> {
    let name = program.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
    let (before, last): (&[&str], &[&str]) = match name.strip_suffix(".exe").unwrap_or(&name) {
        "powershell" | "pwsh" => {
            (&["-nologo", "-noprofile", "-noninteractive", "-mta", "-sta"], &["-command", "-c"])
        }
        "sh" | "bash" | "zsh" | "dash" | "ash" | "ksh" | "fish" => (&[], &["-c", "-lc", "-cl"]),
        "cmd" => (&["/d", "/s"], &["/c"]),
        _ => return None,
    };
    let mut at = 0;
    loop {
        let word = rest[at..].split(char::is_whitespace).next()?;
        let lower = word.to_ascii_lowercase();
        at += word.len();
        if last.contains(&lower.as_str()) {
            return Some(at);
        }
        if !before.contains(&lower.as_str()) {
            return None;
        }
        at += rest[at..].len() - rest[at..].trim_start().len();
    }
}

fn split_program(command: &str) -> Option<(&str, &str)> {
    let command = command.trim_start();
    if let Some(quote) = command.chars().next().filter(|c| matches!(c, '"' | '\'')) {
        let (program, rest) = command[1..].split_once(quote)?;
        return rest.starts_with(char::is_whitespace).then(|| (program, rest.trim_start()));
    }
    let (program, rest) = command.split_once(char::is_whitespace)?;
    Some((program, rest.trim_start()))
}

/// Remove one pair of quotes, only if it encloses the whole text.
fn unquote(text: &str) -> &str {
    let bytes = text.as_bytes();
    let (Some(&first), Some(&last)) = (bytes.first(), bytes.last()) else { return text };
    if bytes.len() < 2 || first != last || !matches!(first, b'"' | b'\'') {
        return text;
    }
    let inner = &bytes[1..bytes.len() - 1];
    let mut escaped = false;
    for &byte in inner {
        if byte == first && !escaped {
            return text;
        }
        escaped = matches!(byte, b'\\' | b'`') && !escaped;
    }
    &text[1..text.len() - 1]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwraps_only_plain_command_strings() {
        for (shown, command) in [
            ("cargo test", "bash -lc 'cargo test'"),
            ("ls", r#""C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -Command "ls""#),
            ("dir", "cmd.exe /d /s /c dir"),
            ("echo 'a' 'b'", "sh -c echo 'a' 'b'"),
            ("'a' && 'b'", "sh -c 'a' && 'b'"),
            ("bash script.sh", "bash script.sh"),
            ("bash -x -c ls", "bash -x -c ls"),
            ("bash -c", "bash -c"),
            ("node -c x", "node -c x"),
            ("", ""),
        ] {
            assert_eq!(unwrap(command), shown, "{command}");
        }
    }

    #[test]
    fn reads_argument_vectors() {
        assert_eq!(from_argv(&["bash", "-lc", "echo \"hi\"\nls"]), "echo \"hi\"\nls");
        assert_eq!(from_argv(&["git", "commit", "-m", "two words"]), "git commit -m \"two words\"");
        assert_eq!(from_argv(&[]), "");
    }
}
