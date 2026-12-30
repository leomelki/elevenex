//! Files that a conversation mentions.
//!
//! The text comes from an agent or from a person quoting one. It may be a path
//! relative to the checkout, an absolute one, a `file:` URL, percent-encoded or
//! not, and may end in a position. What it leads to decides whether it may be
//! opened, never how it looks.

use crate::{
    FileReader, Root, TreePath, What,
    fault::{Explain, blocking, explain},
    kind,
    path::is_private,
    root::plain,
};
use base::{Error, Result};
use serde::Serialize;
use std::path::{Component, Path, PathBuf};

/// Where a link in a conversation leads.
#[derive(Clone, Debug)]
pub struct Link {
    pub target: Target,
    /// A file or a folder.
    pub kind: What,
    /// Counted from one, when the link names a position.
    pub line: Option<u32>,
    pub column: Option<u32>,
}

#[derive(Clone, Debug)]
pub enum Target {
    Inside(TreePath),
    /// Somewhere else on this machine: a grant for exactly that file or folder.
    /// Opening it is the person's decision, so keep it read-only and per click.
    Outside(Root),
}

/// A picture or a video that may be shown in a conversation.
#[derive(Debug)]
pub struct Media {
    pub file: FileReader,
    pub kind: MediaKind,
    pub content_type: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaKind {
    Picture,
    Video,
}

/// Where the media of one conversation may come from.
#[derive(Clone, Debug)]
pub struct MediaSources {
    /// Relative paths start here.
    pub checkout: Root,
    /// The conversation's own attachments, if it has any.
    pub attachments: Option<Root>,
    /// Folders in which an agent leaves pictures it made. Nothing else is shown
    /// from there.
    pub pictures: Vec<Root>,
}

/// Pictures are decoded whole. Videos are streamed and may have any size.
const LARGEST_PICTURE: u64 = 20 * 1024 * 1024;

impl MediaSources {
    /// Find and open what `reference` mentions. The error does not tell a file
    /// that is missing from one that may not be shown.
    pub async fn open(&self, reference: &str) -> Result<Media> {
        let (sources, reference) = (self.clone(), reference.to_owned());
        blocking(move || sources.open_now(&reference)).await
    }

    fn open_now(&self, reference: &str) -> Result<Media> {
        let unavailable = || {
            Error::not_found("This picture or video is not available.").code("media-unavailable")
        };
        // `clip.mp4#t=2,5` starts a video at a moment.
        let (plain, moment) = reference.rsplit_once('#').unwrap_or((reference, ""));
        let spellings = [reference, if moment.starts_with("t=") { plain } else { reference }];
        let decoded = spellings.map(decode);
        let spellings = spellings.into_iter().chain(decoded.iter().flatten().map(String::as_str));
        for spelling in spellings {
            let Ok(path) = local_path(&self.checkout, spelling) else { continue };
            let Ok(path) = std::fs::canonicalize(path) else { continue };
            return self.show(&path)?.ok_or_else(unavailable);
        }
        Err(unavailable())
    }

    fn show(&self, real: &Path) -> Result<Option<Media>> {
        let any = [Some(&self.checkout), self.attachments.as_ref()].into_iter().flatten();
        let any = any.map(|root| (root, true));
        for (root, videos) in any.chain(self.pictures.iter().map(|root| (root, false))) {
            let Ok(place) = root.place(real) else { continue };
            let mut file = root.reader_now(&place)?;
            let start = file.piece(32)?;
            if let Some(content_type) = kind::picture(&start) {
                if file.size > LARGEST_PICTURE {
                    return Err(Error::too_large("This picture is too large to show.")
                        .code("file-too-large"));
                }
                return Ok(Some(Media { file, kind: MediaKind::Picture, content_type }));
            }
            let named = kind::content_type(place.as_str()).is_some_and(|t| t.starts_with("video/"));
            return Ok(kind::video(&start).filter(|_| videos && named).map(|content_type| Media {
                file,
                kind: MediaKind::Video,
                content_type,
            }));
        }
        Ok(None)
    }
}

impl Link {
    /// Follow a Markdown link: `src/a.rs:12:3`, `/abs/b.md#L4C2`,
    /// `file:///c/d.txt`, `docs/My%20notes`.
    pub async fn follow(root: &Root, link: &str) -> Result<Self> {
        let (root, link) = (root.clone(), link.to_owned());
        blocking(move || {
            let text = decode(&link).unwrap_or(link);
            // A name may really contain `:` or `#`.
            let literal = Self::to(&root, &text, None);
            let Some((path, line, column)) = position(&text) else { return literal };
            literal.or_else(|_| Self::to(&root, path, Some((line, column))))
        })
        .await
    }

    /// The file recorded under exactly this name, as a list of changes gives it.
    pub async fn exact(root: &Root, path: &str) -> Result<Self> {
        let (root, path) = (root.clone(), path.to_owned());
        blocking(move || {
            if path.split(['/', '\\']).any(|name| name == "..") {
                // Would depend on the folder the agent was in.
                return Err(invalid());
            }
            let link = Self::to(&root, &path, None)?;
            if link.kind == What::File { Ok(link) } else { Err(explain(not_found())) }
        })
        .await
    }

    fn to(root: &Root, text: &str, at: Option<(u32, Option<u32>)>) -> Result<Self> {
        let real = std::fs::canonicalize(local_path(root, text)?).explain()?;
        let metadata = std::fs::metadata(&real).explain()?;
        let kind = What::of(metadata.file_type());
        let (line, column) = (at.map(|(line, _)| line), at.and_then(|(_, column)| column));
        if let Ok(place) = root.place(&real) {
            return Ok(Self { target: Target::Inside(place), kind, line, column });
        }
        let names = real.components().filter_map(|part| match part {
            Component::Normal(name) => Some(name),
            _ => None,
        });
        let mut any = false;
        for name in names {
            any = true;
            if name.to_str().is_none_or(is_private) {
                return Err(
                    Error::forbidden("Git's own files cannot be opened here.").code("private-path")
                );
            }
        }
        if !any {
            return Err(Error::invalid("This link leads to a whole disk.").code("invalid-link"));
        }
        let granted = match kind {
            What::File => Root::file_now(&real)?,
            What::Folder => Root::open_now(&real)?,
            What::Other => return Err(explain(not_found())),
        };
        Ok(Self { target: Target::Outside(granted), kind, line, column })
    }
}

fn invalid() -> Error {
    Error::invalid("This link does not lead to a file on this machine.").code("invalid-link")
}
fn not_found() -> std::io::Error {
    std::io::ErrorKind::NotFound.into()
}

/// The path a text means, without looking at the disk. Relative ones start at
/// the checkout. Refuses other machines, devices and hidden streams.
fn local_path(root: &Root, text: &str) -> Result<PathBuf> {
    let text = match text.split_once(':') {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("file") => {
            let rest = rest.strip_prefix("//").ok_or_else(invalid)?;
            let rest = rest.strip_prefix("localhost").unwrap_or(rest);
            // Anything else in front of the path names another machine.
            if !rest.starts_with('/') {
                return Err(invalid());
            }
            rest
        }
        _ => text,
    };
    // Markdown often writes `/C:/folder`.
    let text = match text.strip_prefix('/') {
        Some(rest) if cfg!(windows) && has_drive(rest) => rest,
        _ => text,
    };
    let bytes = text.as_bytes();
    let separator = |at: usize| matches!(bytes.get(at), Some(b'/' | b'\\'));
    if text.is_empty()
        || text.len() > 4096
        || text.chars().any(|c| c < ' ')
        || separator(0) && separator(1)
    {
        return Err(invalid());
    }
    let tail = if cfg!(windows) && has_drive(text) { &text[2..] } else { text };
    if cfg!(windows) && tail.contains(':') || is_url(tail) {
        return Err(invalid());
    }
    let home =
        text.strip_prefix('~').filter(|rest| rest.is_empty() || rest.starts_with(['/', '\\']));
    if let Some(rest) = home {
        let home = std::env::home_dir().ok_or_else(invalid)?;
        return Ok(home.join(rest.trim_start_matches(['/', '\\'])));
    }
    // An absolute path replaces the base. Not in long form, where `..` and `/`
    // are ordinary characters.
    Ok(plain(root.real()).join(text))
}

fn has_drive(text: &str) -> bool {
    matches!(text.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

/// `https:`, `mailto:` and the like, but not `file.rs:12`.
fn is_url(text: &str) -> bool {
    text.split_once(':').is_some_and(|(scheme, rest)| {
        let letters = |c: char| c.is_ascii_alphanumeric() || "+-".contains(c);
        scheme.len() > 1
            && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme.chars().all(letters)
            && !rest.starts_with(|c: char| c.is_ascii_digit())
    })
}

/// Undo percent-encoding. `None` if there is none, or it is not valid.
fn decode(text: &str) -> Option<String> {
    if !text.contains('%') {
        return None;
    }
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let Some((first, after)) = rest.split_first() {
        rest = after;
        if *first != b'%' {
            bytes.push(*first);
            continue;
        }
        let digits = std::str::from_utf8(after.get(..2)?).ok()?;
        bytes.push(u8::from_str_radix(digits, 16).ok()?);
        rest = &after[2..];
    }
    String::from_utf8(bytes).ok()
}

/// Split `path:12`, `path:12:3`, `path#L12`, `path#L12C3` and `path#L12-L20`.
fn position(text: &str) -> Option<(&str, u32, Option<u32>)> {
    let number = |digits: &str| {
        let plain = digits.bytes().all(|b| b.is_ascii_digit());
        digits.parse().ok().filter(|n| plain && (1..=10_000_000).contains(n))
    };
    // Only `#L…` is a position. The name of a file may contain `#` too.
    let mark = text.rsplit_once('#').and_then(|(path, mark)| Some((path, mark.strip_prefix('L')?)));
    if let Some((path, mark)) = mark {
        let start = mark.split('-').next()?;
        let (line, column) = match start.split_once('C') {
            Some((line, column)) => (line, Some(number(column)?)),
            None => (start, None),
        };
        return Some((path, number(line)?, column));
    }
    let (before, last) = text.rsplit_once(':')?;
    let last = number(last)?;
    match before.rsplit_once(':').and_then(|(path, line)| Some((path, number(line)?))) {
        Some((path, line)) => Some((path, line, Some(last))),
        None => Some((before, last, None)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_positions_from_paths() {
        assert_eq!(position("a.rs:12:3"), Some(("a.rs", 12, Some(3))));
        assert_eq!(position("a.rs:12"), Some(("a.rs", 12, None)));
        assert_eq!(position("C:/a.rs:12"), Some(("C:/a.rs", 12, None)));
        assert_eq!(position("a#b.md#L4C2"), Some(("a#b.md", 4, Some(2))));
        assert_eq!(position("a.md#L4-L9"), Some(("a.md", 4, None)));
        assert_eq!(position("a #.md:4"), Some(("a #.md", 4, None)));
        for none in ["a.rs", "a.rs:0", "a.rs:x", "a#section", "C:/a.rs", "a.rs:99999999"] {
            assert_eq!(position(none), None, "{none}");
        }
    }

    #[test]
    fn tells_addresses_from_files() {
        for url in ["https://x.y/a.png", "mailto:a@b", "data:image/png;base64,xx", "vscode:x"] {
            assert!(is_url(url), "{url}");
        }
        for file in ["a.rs:12", "src/a.rs", "main:12", "a b:c"] {
            assert!(!is_url(file), "{file}");
        }
        assert_eq!(decode("a%20b%C3%A9").as_deref(), Some("a bé"));
        assert_eq!((decode("a%2"), decode("a%zz"), decode("a")), (None, None, None));
    }
}
