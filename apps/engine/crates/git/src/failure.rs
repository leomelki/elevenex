//! Turns what Git prints when it fails into something a person can act on.

use base::{Error, Kind, clip};

/// How Git words a problem, and how we do. Checked in order.
///
/// Children run with `LANGUAGE=en`, so the wording does not depend on the
/// user's language. It has been stable for years; an unknown wording still
/// produces Git's own message, only without a code.
const KNOWN: &[(&[&str], Kind, &str, &str)] = &[
    (
        &["host key verification failed", "remote host identification has changed"],
        Kind::Unavailable,
        "git-host-key",
        "This machine does not trust the server's SSH key yet. Connect to it once with ssh in a terminal, then try again.",
    ),
    (
        &[
            "permission denied (",
            "authentication failed",
            "could not read username",
            "could not read password",
            "terminal prompts disabled",
            "repository not found",
            "access denied",
            "invalid credentials",
            "returned error: 401",
            "returned error: 403",
            "http 401",
            "http 403",
            "no supported authentication methods",
        ],
        Kind::Unavailable,
        "git-auth",
        "The server refused access. Check that this machine is signed in and may use the repository.",
    ),
    (
        &[
            "could not resolve host",
            "connection timed out",
            "connection refused",
            "connection reset",
            "connection was reset",
            "recv failure",
            "send failure",
            "connection closed",
            "network is unreachable",
            "no route to host",
            "operation timed out",
            "failed to connect",
            "couldn't connect to server",
            "early eof",
            "unexpected disconnect",
            "rpc failed",
            "the remote end hung up",
            "broken pipe",
            "ssl connect error",
            "ssl_connect",
            "schannel",
            "gnutls",
        ],
        Kind::Unavailable,
        "git-offline",
        "The server could not be reached. Check the network connection.",
    ),
    (
        // Ends every SSH failure, so it only means something when nothing else matched.
        &["could not read from remote repository"],
        Kind::Unavailable,
        "git-auth",
        "The server refused access. Check that this machine is signed in and may use the repository.",
    ),
    (
        &["couldn't find remote ref", "no such remote ref", "not found in upstream"],
        Kind::NotFound,
        "missing-ref",
        "It does not exist on the server.",
    ),
    (
        &[
            "does not appear to be a git repository",
            "no such remote",
            "no configured push destination",
        ],
        Kind::NotFound,
        "missing-remote",
        "The remote is not set up or its address is wrong.",
    ),
    (
        &["detected dubious ownership"],
        Kind::Forbidden,
        "unsafe-repository",
        "The folder belongs to another user, so Git refuses to use it. Add it to safe.directory in your Git settings if you trust it.",
    ),
    (
        &["not a git repository"],
        Kind::NotFound,
        "not-a-repository",
        "The folder is not a Git repository.",
    ),
    (
        &["unknown repository extension", "expected git repo version"],
        Kind::Unavailable,
        "git-too-old",
        "The repository uses a format this version of Git does not support. Update Git.",
    ),
    (
        &["no space left on device", "not enough space on the disk"],
        Kind::Unavailable,
        "disk-full",
        "The disk is full.",
    ),
    (
        &["filename too long", "file name too long"],
        Kind::Conflict,
        "path-too-long",
        "A file path is too long for this system. On Windows, turn on core.longpaths in Git or use a shorter folder.",
    ),
    (
        &["please tell me who you are", "unable to auto-detect email address", "empty ident name"],
        Kind::Conflict,
        "identity-missing",
        "Git does not know your name and email yet. Set user.name and user.email with git config.",
    ),
    (
        &[
            "failed to sign the data",
            "gpg failed to sign",
            "couldn't sign",
            "failed to write commit object",
        ],
        Kind::Conflict,
        "signing-failed",
        "The commit could not be signed. Check your signing key and its agent.",
    ),
    (
        &["would be overwritten by", "please commit your changes or stash them"],
        Kind::Conflict,
        "local-changes",
        "Files with local changes are in the way. Commit or move them first.",
    ),
    (
        &["you have unstaged changes", "your index contains uncommitted changes"],
        Kind::Conflict,
        "local-changes",
        "There are uncommitted changes. Commit them first.",
    ),
    (
        &["is already checked out at", "is already used by worktree at"],
        Kind::Conflict,
        "branch-in-use",
        "The branch is checked out in another worktree.",
    ),
    (
        &["a branch named '"],
        Kind::Conflict,
        "branch-exists",
        "A branch with this name already exists.",
    ),
    (
        &["' exists; cannot create"],
        Kind::Conflict,
        "branch-exists",
        "A branch with the same beginning is in the way.",
    ),
    (
        &[".lock': file exists", "another git process seems to be running", "cannot lock ref"],
        Kind::Conflict,
        "git-locked",
        "Another Git command is using the repository. Try again when it is done.",
    ),
    (
        &[
            "bad object",
            "object file is empty",
            "is corrupt",
            "unable to read tree",
            "missing blob",
        ],
        Kind::Unavailable,
        "missing-objects",
        "Some of the repository's history is missing or damaged.",
    ),
    (
        &["unknown revision", "bad revision", "needed a single revision", "invalid reference"],
        Kind::NotFound,
        "missing-ref",
        "It does not exist in this repository.",
    ),
    (
        &["permission denied", "access is denied", "operation not permitted"],
        Kind::Conflict,
        "files-in-use",
        "Some files are open in another program or may not be changed.",
    ),
];

/// `lead` says what we were trying to do, as a full sentence.
pub(crate) fn explain(lead: &str, stderr: &str) -> Error {
    let lines = meaningful_lines(stderr);
    let text = lines.join("\n");
    let lower = text.to_lowercase();
    let known = KNOWN.iter().find(|(patterns, ..)| patterns.iter().any(|p| lower.contains(p)));
    let error = match known {
        Some((_, kind, code, advice)) => Error::new(*kind, format!("{lead} {advice}")).code(*code),
        None => match verdict(&lines) {
            Some(line) => Error::conflict(format!("{lead} Git says: {line}")).code("git-failed"),
            None => Error::conflict(lead.to_owned()).code("git-failed"),
        },
    };
    if text.is_empty() { error } else { error.source_error(clip(&text, 4000).text.to_owned()) }
}

/// Git's own conclusion: the last `fatal:` or `error:` line, or the last line.
fn verdict(lines: &[String]) -> Option<String> {
    let marked = |line: &&String| line.starts_with("fatal: ") || line.starts_with("error: ");
    let line = lines.iter().rev().find(marked).or(lines.last())?;
    Some(sentence(line.trim_start_matches("fatal: ").trim_start_matches("error: ")))
}

/// What the server said itself, in one line.
pub(crate) fn from_server(stderr: &str) -> Option<String> {
    let lines = stderr.split(['\r', '\n']).filter(|line| plain(line).starts_with("remote: "));
    let said = meaningful_lines(&lines.collect::<Vec<_>>().join("\n")).join(" ");
    let said = said.split_whitespace().collect::<Vec<_>>().join(" ");
    (!said.is_empty()).then(|| sentence(&said))
}

/// Of a length that fits into a message.
fn sentence(line: &str) -> String {
    let clipped = clip(line, 300);
    let end = if clipped.cut {
        "…"
    } else if line.ends_with(['.', '!', '?']) {
        ""
    } else {
        "."
    };
    format!("{}{end}", clipped.text.trim_end())
}

/// What a hook or a server printed, for showing as it is: at most `bytes` from
/// the end, because the conclusion comes last.
pub(crate) fn tail(stderr: &str, bytes: usize) -> String {
    let text = meaningful_lines(stderr).join("\n");
    let start = text.ceil_char_boundary(text.len().saturating_sub(bytes));
    text[start..].trim().to_owned()
}

/// Lines without progress, hints, colours and credentials.
fn meaningful_lines(stderr: &str) -> Vec<String> {
    stderr
        .split(['\r', '\n'])
        .map(|line| redact(&plain(line)))
        .map(|line| line.strip_prefix("remote: ").map_or(line.clone(), str::to_owned))
        .filter(|line| !line.trim().is_empty())
        .filter(|line| !line.starts_with("hint: ") && !line.starts_with("warning: "))
        .filter(|line| progress(line).is_none())
        .map(|line| line.trim_end().to_owned())
        .collect()
}

/// `Receiving objects:  45% (9/20)` and its relatives, as phase and percent.
pub(crate) fn progress(line: &str) -> Option<(&str, Option<u8>)> {
    const PHASES: &[&str] = &[
        "Enumerating objects",
        "Counting objects",
        "Compressing objects",
        "Receiving objects",
        "Resolving deltas",
        "Unpacking objects",
        "Writing objects",
        "Updating files",
        "Checking out files",
        "Checking connectivity",
        "Finding sources",
        "Expanding reachable commits in commit graph",
        "Filtering content",
        "Auto packing the repository",
        "Total ",
    ];
    let line = line.strip_prefix("remote: ").unwrap_or(line);
    let phase = PHASES.iter().find(|phase| line.starts_with(**phase))?;
    let percent = line[phase.len()..]
        .trim_start_matches([':', ' '])
        .split_once('%')
        .and_then(|(number, _)| number.trim().parse().ok());
    Some((phase, percent))
}

/// Without terminal control sequences.
fn plain(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // `ESC [ … letter`. Anything else after ESC is dropped with it.
            if chars.next() == Some('[') {
                chars.by_ref().find(char::is_ascii_alphabetic);
            }
        } else if !c.is_control() || c == '\t' {
            out.push(c);
        }
    }
    out
}

/// `https://user:token@host` keeps only its host.
fn redact(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(at) = rest.find("://") {
        let (before, after) = rest.split_at(at + 3);
        out.push_str(before);
        let end =
            after.find(|c: char| c == '/' || c.is_whitespace() || c == '\'').unwrap_or(after.len());
        rest = match after[..end].rfind('@') {
            Some(login) => {
                out.push_str("***");
                &after[login..]
            }
            None => after,
        };
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_to_do_instead_of_what_git_printed() {
        let cases = [
            (
                "remote: Enumerating objects: 5, done.\rReceiving objects:  45% (9/20)\nfatal: Could not resolve host: github.com",
                "git-offline",
            ),
            (
                "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
                "git-auth",
            ),
            (
                "ssh: connect to host h port 22: Connection timed out\nfatal: Could not read from remote repository.",
                "git-offline",
            ),
            (
                "fatal: could not read Username for 'https://x': terminal prompts disabled",
                "git-auth",
            ),
            (
                "Host key verification failed.\nfatal: Could not read from remote repository.",
                "git-host-key",
            ),
            ("fatal: couldn't find remote ref refs/heads/gone", "missing-ref"),
            (
                "fatal: Unable to create '/r/.git/index.lock': File exists.\n\nAnother git process seems to be running",
                "git-locked",
            ),
            ("error: unable to create file a/b: Filename too long", "path-too-long"),
        ];
        for (stderr, code) in cases {
            let error = explain("Could not fetch origin/main.", stderr);
            assert!(error.has_code(code), "{stderr:?} became {error:?}");
            assert!(error.message().starts_with("Could not fetch origin/main. "));
            assert!(!error.message().contains("fatal"));
        }
    }

    #[test]
    fn keeps_an_unknown_reason_short_and_free_of_noise() {
        let error = explain(
            "Could not push.",
            "Counting objects: 100% (1/1)\nhint: try harder\nerror: \u{1b}[31msomething odd\u{1b}[0m",
        );
        assert_eq!(error.message(), "Could not push. Git says: something odd.");
        assert_eq!(explain("Could not push.", "").message(), "Could not push.");
    }

    #[test]
    fn says_what_a_server_said_in_a_line() {
        let text = "Writing objects: 100% (3/3), done.\nremote: Resolving deltas: 100% (1/1)\rremote: \nremote: error: GH006: Protected branch update failed.        \nremote: \u{1b}[31merror: 1 review is  required\u{1b}[0m\nTo https://me:s3cret@host/a.git\nerror: failed to push some refs to 'https://host/a.git'";
        let said = from_server(text).unwrap();
        assert_eq!(
            said,
            "error: GH006: Protected branch update failed. error: 1 review is required."
        );
        assert_eq!(from_server("remote: \nerror: failed to push some refs to 'x'"), None);
        let long = from_server(&format!("remote: {}", "x".repeat(900))).unwrap();
        assert_eq!((long.chars().count(), long.ends_with('…')), (301, true));
    }

    #[test]
    fn never_shows_credentials() {
        let text =
            "fatal: unable to access 'https://me:s3cret@host/a.git/': odd, see https://host/b@c";
        let error = explain("Could not push.", text);
        assert!(!format!("{error:?}").contains("s3cret"));
        assert!(error.message().contains("https://***@host/a.git/"));
        assert!(error.message().contains("https://host/b@c"));
    }

    #[test]
    fn reads_progress() {
        assert_eq!(
            progress("remote: Counting objects:  7% (1/13)"),
            Some(("Counting objects", Some(7)))
        );
        assert_eq!(
            progress("Receiving objects: 100% (9/9), done."),
            Some(("Receiving objects", Some(100)))
        );
        assert_eq!(progress("Enumerating objects: 5, done."), Some(("Enumerating objects", None)));
        assert_eq!(progress("fatal: no"), None);
    }
}
