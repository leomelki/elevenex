use base::TaskId;
use serde::{Deserialize, Serialize};
use std::fmt;

/// Which artefact, and optionally which revision, page and part of it.
///
/// Written as `elevenex-artefact:<task>/<id>@<revision>?page=<page>#<part>`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Address {
    pub task_id: TaskId,
    pub id: String,
    /// The newest if left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
}

const SCHEME: &str = "elevenex-artefact:";

impl Address {
    /// Accepts the address alone or a whole Markdown link around it.
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let target = match text.strip_prefix('[') {
            Some(link) => link.strip_suffix(')')?.rsplit_once("](")?.1,
            None => text,
        };
        let rest = target.strip_prefix(SCHEME)?;
        let (rest, part) = split(rest, '#');
        let (rest, query) = split(rest, '?');
        let (rest, revision) = split(rest, '@');
        let (task, id) = rest.split_once('/')?;
        let address = Self {
            task_id: task.parse().ok()?,
            id: id.to_owned(),
            revision: match revision {
                Some(text) if text.starts_with(|c: char| ('1'..='9').contains(&c)) => {
                    Some(text.parse().ok()?)
                }
                Some(_) => return None,
                None => None,
            },
            page: match query {
                Some(query) => Some(query.strip_prefix("page=")?.to_owned()),
                None => None,
            },
            part: part.map(ToOwned::to_owned),
        };
        let page =
            |page: &String| is_bundle_path(page) && crate::content_type(page) == Some("text/html");
        let valid = is_id(&address.id)
            && address.page.as_ref().is_none_or(page)
            && address.part.as_deref().is_none_or(is_part_id);
        valid.then_some(address)
    }

    /// A link to put into a reply.
    pub fn markdown(&self, title: &str) -> String {
        let mut label = String::with_capacity(title.len());
        for c in title.chars() {
            if matches!(c, '[' | ']' | '\\') {
                label.push('\\');
            }
            label.push(c);
        }
        format!("[{label}]({self})")
    }
}

impl fmt::Display for Address {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{SCHEME}{}/{}", self.task_id, self.id)?;
        if let Some(revision) = self.revision {
            write!(f, "@{revision}")?;
        }
        if let Some(page) = &self.page {
            write!(f, "?page={page}")?;
        }
        if let Some(part) = &self.part {
            write!(f, "#{part}")?;
        }
        Ok(())
    }
}

fn split(text: &str, at: char) -> (&str, Option<&str>) {
    text.split_once(at).map_or((text, None), |(before, after)| (before, Some(after)))
}

/// Lowercase words joined by hyphens, at most 64 characters.
pub fn is_id(text: &str) -> bool {
    let plain = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
    !text.is_empty() && text.len() <= 64 && !text.starts_with('-') && text.bytes().all(plain)
}

/// What HTML authors use as element ids, minus what would need escaping.
pub fn is_part_id(text: &str) -> bool {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"_.:-".contains(&b);
    text.starts_with(|c: char| c.is_ascii_alphanumeric())
        && text.len() <= 80
        && text.bytes().all(plain)
}

/// A relative path that is the same on every system and in a URL.
pub fn is_bundle_path(text: &str) -> bool {
    let is_name = |name: &str| {
        name.starts_with(|c: char| c.is_ascii_alphanumeric())
            && !name.ends_with('.')
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && crate::path::is_portable(name)
    };
    text.len() <= 240 && text.split('/').all(is_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_back_what_it_writes() {
        for text in [
            "elevenex-artefact:1/report",
            "elevenex-artefact:12/a-b@3",
            "elevenex-artefact:12/a@3?page=details/m.html#row-1",
            "elevenex-artefact:12/a#x.y:z",
        ] {
            let address = Address::parse(text).unwrap();
            assert_eq!(address.to_string(), text);
            assert_eq!(Address::parse(&address.markdown("A [b] \\ c")), Some(address));
        }
        for bad in [
            "",
            "report",
            "elevenex-artefact:0/a",
            "elevenex-artefact:1/A",
            "elevenex-artefact:1/a@0",
            "elevenex-artefact:1/a@01",
            "elevenex-artefact:1/a@",
            "elevenex-artefact:1/a?page=../x.html",
            "elevenex-artefact:1/a?page=x.css",
            "elevenex-artefact:1/a?x=1",
            "elevenex-artefact:1/a# b",
            "[x](https://example.com)",
            "elevenex-artefact:1/nul@1#",
        ] {
            assert_eq!(Address::parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn bundle_paths_work_everywhere() {
        for good in ["a.html", "a/b-c/d_1.css"] {
            assert!(is_bundle_path(good), "{good}");
        }
        for bad in [
            "", "/a", "a/", "../a", ".a", "a/.b", "a b", "a.", "nul.txt", "x/COM1", "é", "a\\b",
            "a:b",
        ] {
            assert!(!is_bundle_path(bad), "{bad}");
        }
    }
}
